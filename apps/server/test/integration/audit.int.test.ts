import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { sql } from 'drizzle-orm';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp } from '../../src/bootstrap/run.js';
import { loadConfig } from '../../src/common/config/config.js';
import { ProblemException } from '../../src/common/errors/problem.js';
import {
  NoPrincipalSource,
  type AuthenticatedPrincipal,
  type PrincipalSource,
} from '../../src/auth/permissions/index.js';
import { loadContractOperations } from '../../src/auth/permissions/contract-operations.js';
import { op, pub } from '../access-probe.module.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import {
  Database,
  DatabaseModule,
  TransactionPoisonedError,
  type Transaction,
} from '../../src/db/index.js';
import {
  AuditContexts,
  AuditModule,
  AuditRecordError,
  SystemActor,
  type AuditContext,
  AuditService,
  type AuditEntryInput,
  type AuditScope,
} from '../../src/modules/audit/index.js';
import { auditChangesAcceptable } from '../../src/modules/audit/audit-rules.js';
import { LEAK_SECRET, PROBE_ACTION, ProbeModule, ProbeService } from '../audit-probe.module.js';
import { addressOf, captureLogger, validEnv, type LogCapture } from '../helpers.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

/**
 * P1-11: the audit log against real PostgreSQL. The service writes in the transaction of the
 * change; secrets and unknown fields never reach the table; the application role cannot alter
 * a row; GET /audit-log filters, scopes and pages.
 */

const document = JSON.parse(
  fs.readFileSync(
    new URL('../../../../packages/contracts/generated/openapi.json', import.meta.url),
    'utf8',
  ),
) as Record<string, unknown>;
const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
addFormats.default(ajv);
ajv.addVocabulary(Object.keys(document));
ajv.addSchema(document, 'api');
const validateList = ajv.getSchema('api#/components/schemas/AuditEntryList');
if (!validateList) throw new Error('contract schema AuditEntryList not found');

let sandbox: Sandbox;
let clockNow = new Date('2026-12-22T10:00:00.000Z');
const setClock = (iso: string) => {
  clockNow = new Date(iso);
};

interface Running {
  readonly app: INestApplication;
  readonly base: string;
  readonly capture: LogCapture;
}
const running: Running[] = [];

/** The real contract, plus the two test-only routes of the probe. */
const contract = [
  ...loadContractOperations(),
  op('GET', '/test-only/audit/secret-reason', pub()),
  op('GET', '/test-only/audit/db-failure', pub()),
];

let seeded = 0;
/**
 * A signed-in operator with a live session, holding `key` in every branch (`'all'`) or in the
 * given branches. Returns the principal source that signs every request in as that operator.
 */
async function signedInAs(scope: AuditScope, key: string): Promise<new () => PrincipalSource> {
  const operatorId = randomUUID();
  const sessionId = randomUUID();
  const setId = randomUUID();
  const n = ++seeded;
  await sandbox.as(sandbox.superUrl(), async (c) => {
    await c.query(
      `INSERT INTO operators (id, username, display_name, password_hash, status, must_change_password)
       VALUES ($1, $2, 'Op', $3, 'active', false)`,
      [
        operatorId,
        `auditor${n}`,
        '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaGhhc2hoYXNoaGFzaA',
      ],
    );
    await c.query(
      `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at, last_used_at, expires_at, absolute_expires_at)
       VALUES ($1, $2, 'manager_web', $3, now(), now(), now() + interval '1 day', now() + interval '2 days')`,
      [sessionId, operatorId, `${randomUUID()}${randomUUID()}`.replaceAll('-', '')],
    );
    await c.query('INSERT INTO permission_sets (id, name) VALUES ($1, $2)', [setId, `audit${n}`]);
    await c.query('INSERT INTO permission_set_items VALUES ($1, $2)', [setId, key]);
    for (const branchId of scope === 'all' ? [null] : scope.branchIds) {
      await c.query(
        'INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id) VALUES ($1, $2, $3, $4)',
        [randomUUID(), operatorId, setId, branchId],
      );
    }
  });
  return class implements PrincipalSource {
    principalOf(): Promise<AuthenticatedPrincipal | undefined> {
      return Promise.resolve({ operatorId, sessionId, authVersion: 1 });
    }
  };
}

async function startApp(
  options: { signedIn?: boolean; scope?: AuditScope; key?: string } = {},
): Promise<Running> {
  const { capture, logger } = captureLogger();
  const config = loadConfig({
    ...validEnv,
    DATABASE_URL: sandbox.appUrl(),
    NODE_ENV: 'test',
    LOG_LEVEL: 'debug',
  });
  const audit = AuditModule.register({ clock: () => clockNow });
  const principalSource =
    options.signedIn === false
      ? NoPrincipalSource
      : await signedInAs(options.scope ?? 'all', options.key ?? 'audit.view');
  const app = await createApiApp(
    config,
    logger,
    [DatabaseModule.register(), audit, ProbeModule.with(audit)],
    { principalSource, contract },
  );
  await app.listen(0, '127.0.0.1');
  const started = { app, base: `http://127.0.0.1:${addressOf(app).port}/api/v1`, capture };
  running.push(started);
  return started;
}

let api: Running;
let probe: ProbeService;
let audit: AuditService;
let database: Database;
let asApp: <T>(work: (c: Client) => Promise<T>) => Promise<T>;
let asSuper: <T>(work: (c: Client) => Promise<T>) => Promise<T>;

beforeAll(async () => {
  sandbox = await Sandbox.create();
  asApp = (work) => sandbox.as(sandbox.appUrl(), work);
  asSuper = (work) => sandbox.as(sandbox.superUrl(), work);
  await sandbox.migrate(defaultMigrationsDir());
  api = await startApp();
  probe = api.app.get(ProbeService);
  audit = api.app.get(AuditService);
  database = api.app.get(Database);
});
afterAll(async () => {
  await Promise.all(running.map((r) => r.app.close()));
  await sandbox.destroy();
});

const auditRows = (where = 'true', values: unknown[] = []) =>
  asSuper((c) =>
    rowsOf(c, `SELECT * FROM audit_log WHERE ${where} ORDER BY occurred_at, id`, values),
  );
const branchExists = async (code: string) =>
  (await asSuper((c) => rowsOf(c, 'SELECT id FROM branches WHERE code = $1', [code]))).length === 1;

let codeCounter = 0;
const nextCode = () => `T${String(++codeCounter).padStart(4, '0')}`;

describe('recording', () => {
  it('stores actor, action, entity, branch, app, device and reason with the change', async () => {
    setClock('2026-12-22T10:00:00.000Z');
    const code = nextCode();
    const id = await probe.createBranch(code);
    const rows = await auditRows('entity_id = $1', [id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_type: 'operator',
      action: PROBE_ACTION,
      entity_type: 'branch',
      entity_id: id,
      branch_id: id,
      app: 'manager_web',
      reason: 'opening a new club',
      changes: { code: { new: code }, status: { new: 'active' } },
    });
    expect(rows[0]?.actor_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rows[0]?.device_id).toMatch(/^[0-9a-f-]{36}$/);
    expect((rows[0]?.occurred_at as Date).toISOString()).toBe('2026-12-22T10:00:00.000Z');
    expect(rows[0]?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab]/);
  });

  it('keeps no audit row when the change rolls back afterwards', async () => {
    const code = nextCode();
    const before = (await auditRows()).length;
    await expect(probe.createBranch(code, { failAfter: true })).rejects.toThrow(/afterwards/);
    expect(await branchExists(code)).toBe(false);
    expect(await auditRows()).toHaveLength(before);
  });

  it('rolls the change back when the audit entry is refused before the insert', async () => {
    const code = nextCode();
    const before = (await auditRows()).length;
    await expect(
      probe.createBranch(code, { changes: { status: { new: 'exploded' } } }),
    ).rejects.toBeInstanceOf(AuditRecordError);
    expect(await branchExists(code)).toBe(false);
    expect(await auditRows()).toHaveLength(before);
  });

  it('rolls the change back when the database refuses the audit row', async () => {
    const code = nextCode();
    const before = (await auditRows()).length;
    // A branch that does not exist: the foreign key of audit_log.branch_id fails (23503).
    await expect(probe.createBranch(code, { branchId: randomUUID() })).rejects.toMatchObject({
      code: '23503',
    });
    expect(await branchExists(code)).toBe(false);
    expect(await auditRows()).toHaveLength(before);
  });

  it('rolls the change back when the context was not issued by the factory', async () => {
    const code = nextCode();
    await expect(
      probe.createBranch(code, {
        context: {
          actorType: 'operator',
          actorId: randomUUID(),
          app: 'manager_web',
        } as unknown as AuditContext,
      }),
    ).rejects.toMatchObject({ code: 'invalid_context' });
    expect(await branchExists(code)).toBe(false);
  });

  it('drops secrets and unknown fields from the stored changes', async () => {
    const code = nextCode();
    const body = {
      code: { new: code },
      password: { new: 'Hunter2-canary' },
      newPin: { new: '4821' },
      refreshTokenHash: { new: 'a'.repeat(64) },
      notListed: { new: 'x' },
    } as unknown as AuditEntryInput['changes'];
    const id = await probe.createBranch(code, { changes: body });
    const [row] = await auditRows('entity_id = $1', [id]);
    expect(row?.changes).toEqual({ code: { new: code } });
    expect(JSON.stringify(row)).not.toMatch(/Hunter2|4821|aaaaaaaa|notListed/);
    expect(api.capture.text).not.toMatch(/Hunter2|4821|aaaaaaaa/);
  });

  it('withholds a legitimate value that looks like a secret instead of failing the change', async () => {
    const code = nextCode();
    const id = await probe.createBranch(code, { changes: { name: { new: 'Bearer Bob' } } });
    expect(await branchExists(code)).toBe(true);
    const [row] = await auditRows('entity_id = $1', [id]);
    expect(row?.changes).toEqual({ name: { new: '[withheld]' } });
  });

  it('records a flag for a secret change, never the secret', async () => {
    const code = nextCode();
    const id = await probe.createBranch(code, { changes: { credentialChanged: { new: true } } });
    const [row] = await auditRows('entity_id = $1', [id]);
    expect(row?.changes).toEqual({ credentialChanged: { new: true } });
  });

  it('refuses an entry for an unknown action and does not touch the database', async () => {
    const before = (await auditRows()).length;
    await expect(
      database.withTransaction({ isolation: 'read committed' }, (tx) =>
        audit.record(tx, SystemActor.for('test-job'), {
          action: 'nothing.registered',
          entity: { type: 'branch', id: randomUUID() },
        }),
      ),
    ).rejects.toMatchObject({ code: 'unknown_action' });
    expect(await auditRows()).toHaveLength(before);
  });

  it('records a system action without an actor id', async () => {
    const id = randomUUID();
    await database.withTransaction({ isolation: 'read committed' }, (tx) =>
      audit.record(tx, SystemActor.for('test-job'), {
        action: PROBE_ACTION,
        entity: { type: 'branch', id },
      }),
    );
    const [row] = await auditRows('entity_id = $1', [id]);
    expect(row).toMatchObject({
      actor_type: 'system',
      actor_id: null,
      branch_id: null,
      changes: {},
    });
  });
});

describe('the application role cannot alter the log', () => {
  it('has no UPDATE, DELETE or TRUNCATE on audit_log', async () => {
    await probe.createBranch(nextCode());
    const state = (text: string) => asApp((c) => sqlStateOfFailure(c.query(text)));
    expect(await state(`UPDATE audit_log SET reason = 'x'`)).toBe('42501');
    expect(await state('DELETE FROM audit_log')).toBe('42501');
    expect(await state('TRUNCATE audit_log')).toBe('42501');
  });

  it('is stopped by the trigger even for the superuser', async () => {
    const state = (text: string) => asSuper((c) => sqlStateOfFailure(c.query(text)));
    expect(await state(`UPDATE audit_log SET reason = 'x'`)).toBe('CG001');
    expect(await state('DELETE FROM audit_log')).toBe('CG001');
  });
});

describe('the TypeScript rules and the CHECK agree', () => {
  const keys = [
    'status',
    'displayName',
    'password',
    'newPassword',
    'passwordChangedAt',
    'mustChangePassword',
    'passwordChangeFailures',
    'credentialChanged',
    'tokenCount',
    'tokenHash',
    'pin',
    'newPin',
    'pinRequired',
    'pinned',
    'otp',
    'cvv',
    'jwtEnabled',
    'api_key',
    'apiKeyBy',
    'Authorization',
    'cookieAt',
    'oldValue',
    'sessionId',
    'old',
    'new',
  ];
  const values: unknown[] = [
    true,
    5,
    null,
    'active',
    '',
    'x',
    '2026-12-22',
    '2026-12-22T10:00:00Z',
    '2026-12-22T10:00:00.123+08:00',
    '2026-12-22 10:00',
    '$argon2id$v=19$m=1$abc',
    ' $argon2id',
    'a'.repeat(63),
    'a'.repeat(64),
    'F'.repeat(70),
    'Bearer abc',
    'bearer\tabc',
    'Bearing',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
    'eyJabc',
    'a1'.repeat(19),
    'a1'.repeat(20),
    `${'a'.repeat(39)}1`,
    'a'.repeat(45),
    '1'.repeat(45),
    'abc/def+ghi_jkl-mno1234567890abcdefghijkl==',
    'Main Branch',
  ];

  const documents: unknown[] = [];
  for (const key of keys) {
    for (const value of values) {
      documents.push({ [key]: value }, { [key]: { new: value } }, { x: [{ [key]: [value] }] });
    }
  }
  documents.push({}, { a: {} }, { a: [] }, { a: [[], {}] });

  const dbAccepts = async (c: Client, doc: unknown) => {
    const { rows } = await c.query('SELECT club_audit_changes_ok_3($1::jsonb) AS ok', [
      JSON.stringify(doc),
    ]);
    return (rows[0] as { ok: boolean }).ok;
  };

  it('accept and refuse the same documents', async () => {
    const mismatches: string[] = [];
    await asApp(async (c) => {
      for (const doc of documents) {
        if ((await dbAccepts(c, doc)) !== auditChangesAcceptable(doc)) {
          mismatches.push(JSON.stringify(doc));
        }
      }
    });
    expect(mismatches).toEqual([]);
  });

  it('agree on random strings around the length and shape limits', async () => {
    let seed = 20261222;
    const next = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const alphabets = [
      '0123456789abcdefABCDEF',
      'abcdefghijklmnopqrstuvwxyz',
      'abcXYZ0123456789+/_-=',
      'ab 12.',
    ];
    const lengths = [1, 20, 39, 40, 41, 63, 64, 65, 80];
    const mismatches: string[] = [];
    await asApp(async (c) => {
      for (let i = 0; i < 400; i++) {
        const alphabet = alphabets[Math.floor(next() * alphabets.length)] ?? 'a';
        const length = lengths[Math.floor(next() * lengths.length)] ?? 5;
        const text = Array.from(
          { length },
          () => alphabet[Math.floor(next() * alphabet.length)],
        ).join('');
        const doc = { name: { new: text }, credentialChanged: { new: text } };
        if ((await dbAccepts(c, doc)) !== auditChangesAcceptable(doc)) mismatches.push(text);
      }
    });
    expect(mismatches).toEqual([]);
  });
});

describe('GET /audit-log', () => {
  const get = (path: string, base = api.base) => fetch(`${base}/audit-log${path}`);
  const branchA = randomUUID();
  const branchB = randomUUID();
  const actorX = randomUUID();
  const actorY = randomUUID();
  const entity1 = randomUUID();
  const entity2 = randomUUID();
  const range = '&from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00Z';

  async function put(
    at: string,
    options: {
      branch?: string | null;
      actor?: string;
      entity?: string;
      action?: string;
      entityType?: string;
    } = {},
  ) {
    setClock(at);
    await database.withTransaction({ isolation: 'read committed' }, (tx) =>
      audit.record(
        tx,
        AuditContexts.forPrincipal({
          actorType: 'operator',
          actorId: options.actor ?? actorX,
          app: 'manager_web',
        }),
        {
          action: options.action ?? PROBE_ACTION,
          entity: { type: options.entityType ?? 'branch', id: options.entity ?? randomUUID() },
          branchId: options.branch === undefined ? null : options.branch,
        },
      ),
    );
  }

  beforeAll(async () => {
    await asSuper(async (c) => {
      for (const [id, code] of [
        [branchA, 'LISTA'],
        [branchB, 'LISTB'],
      ] as const) {
        await c.query(`INSERT INTO branches (id, code, name) VALUES ($1, $2, 'Branch')`, [
          id,
          code,
        ]);
      }
    });
    audit.registry.register({ action: 'list.other', entityType: 'thing', fields: {} });
    await put('2026-01-01T00:00:00.000Z', { branch: branchA, actor: actorX, entity: entity1 });
    await put('2026-01-02T00:00:00.000Z', { branch: branchB, actor: actorY, entity: entity2 });
    await put('2026-01-03T00:00:00.000Z', { branch: null, actor: actorX, entity: entity1 });
    await put('2026-01-04T00:00:00.000Z', {
      branch: branchA,
      actor: actorY,
      action: 'list.other',
      entityType: 'thing',
    });
  });

  const daysOf = async (res: Response) => {
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { occurredAt: string }[] };
    return body.items.map((i) => i.occurredAt.slice(0, 10));
  };

  it('answers newest first, with no-store headers, and matches the contract', async () => {
    const res = await get('?from=2026-01-01T00:00:00Z&to=2026-02-01T00:00:00Z');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('pragma')).toBe('no-cache');
    const body = (await res.json()) as { items: { occurredAt: string }[] };
    expect(validateList(body), JSON.stringify(validateList.errors)).toBe(true);
    expect(body.items.map((i) => i.occurredAt)).toEqual([
      '2026-01-04T00:00:00.000Z',
      '2026-01-03T00:00:00.000Z',
      '2026-01-02T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ]);
  });

  it('filters by actor, action, entity type, entity id and branch', async () => {
    expect(await daysOf(await get(`?actorId=${actorY}${range}`))).toEqual([
      '2026-01-04',
      '2026-01-02',
    ]);
    expect(await daysOf(await get(`?action=list.other${range}`))).toEqual(['2026-01-04']);
    expect(await daysOf(await get(`?entityType=thing${range}`))).toEqual(['2026-01-04']);
    expect(await daysOf(await get(`?entityId=${entity1}${range}`))).toEqual([
      '2026-01-03',
      '2026-01-01',
    ]);
    expect(await daysOf(await get(`?branchId=${branchA}${range}`))).toEqual([
      '2026-01-04',
      '2026-01-01',
    ]);
    expect(await daysOf(await get(`?branchId=${branchB}&actorId=${actorX}${range}`))).toEqual([]);
  });

  it('treats from as inclusive and to as exclusive', async () => {
    expect(await daysOf(await get('?from=2026-01-02T00:00:00Z&to=2026-01-04T00:00:00Z'))).toEqual([
      '2026-01-03',
      '2026-01-02',
    ]);
  });

  it('refuses a malformed query with a problem', async () => {
    for (const q of ['?limit=0', '?branchId=x', '?from=yesterday', '?cursor=zzz', '?nope=1']) {
      const res = await get(q);
      expect(res.status, q).toBe(400);
      expect(res.headers.get('content-type')).toMatch(/problem\+json/);
    }
  });

  it('answers 401 without a signed-in operator', async () => {
    const closed = await startApp({ signedIn: false });
    const res = await get('', closed.base);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ status: 401, code: 'unauthenticated' });
  });

  it('answers 403 to an operator who does not hold audit.view', async () => {
    const other = await startApp({ key: 'branches.view' });
    const res = await get('', other.base);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ status: 403, code: 'forbidden' });
  });

  describe('branch scope', () => {
    const q = (extra: Record<string, string | number> = {}) => ({
      limit: 50,
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-02-01T00:00:00Z',
      ...extra,
    });
    const days = async (query: ReturnType<typeof q>, scope: AuditScope) =>
      (await audit.list(query, scope)).items.map((i) => i.occurredAt.slice(0, 10));

    it('shows only the branches in scope, and no entry without a branch', async () => {
      expect(await days(q(), { branchIds: [branchA] })).toEqual(['2026-01-04', '2026-01-01']);
      expect(await days(q(), { branchIds: [branchA, branchB] })).toEqual([
        '2026-01-04',
        '2026-01-02',
        '2026-01-01',
      ]);
      expect(await days(q(), 'all')).toEqual([
        '2026-01-04',
        '2026-01-03',
        '2026-01-02',
        '2026-01-01',
      ]);
      expect(await days(q(), { branchIds: [] })).toEqual([]);
    });

    it('answers 404 for a branch outside the scope, and no filter widens the scope', async () => {
      const outside = audit.list(q({ branchId: branchB }), { branchIds: [branchA] });
      await expect(outside).rejects.toBeInstanceOf(ProblemException);
      await expect(outside).rejects.toMatchObject({ code: 'not_found' });
      // An entity that lives in branch B, asked for by id, stays hidden from a caller of branch A.
      expect(await days(q({ entityId: entity2 }), { branchIds: [branchA] })).toEqual([]);
      expect(await days(q({ actorId: actorY }), { branchIds: [branchA] })).toEqual(['2026-01-04']);
    });

    it('keeps the scope on every later page', async () => {
      const first = await audit.list(q({ limit: 1 }), { branchIds: [branchA] });
      expect(first.items).toHaveLength(1);
      expect(first.page.nextCursor).toBeDefined();
      const second = await audit.list(q({ limit: 1, cursor: first.page.nextCursor ?? '' }), {
        branchIds: [branchA],
      });
      expect(second.items.map((i) => i.occurredAt.slice(0, 10))).toEqual(['2026-01-01']);
      expect(second.page.nextCursor).toBeUndefined();
      // A cursor taken in one scope, used in another, shows only what the other scope allows.
      const narrowed = await audit.list(q({ limit: 5, cursor: first.page.nextCursor ?? '' }), {
        branchIds: [branchB],
      });
      expect(narrowed.items.map((i) => i.branchId)).toEqual([branchB]);
    });
  });

  describe('paging', () => {
    const count = 23;
    const window = {
      entityType: 'pagerow',
      from: '2027-03-01T00:00:00Z',
      to: '2027-03-02T00:00:00Z',
    };

    const addPageRow = () =>
      database.withTransaction({ isolation: 'read committed' }, (tx) =>
        audit.record(tx, SystemActor.for('test-job'), {
          action: 'page.row',
          entity: { type: 'pagerow', id: randomUUID() },
        }),
      );

    beforeAll(async () => {
      audit.registry.register({ action: 'page.row', entityType: 'pagerow', fields: {} });
      // Four rows share each timestamp: the id breaks the tie.
      for (let i = 0; i < count; i++) {
        setClock(`2027-03-01T00:00:00.${String(100 + Math.floor(i / 4))}Z`);
        await addPageRow();
      }
    });

    async function collect(limit: number, between?: () => Promise<void>) {
      const ids: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 100; guard++) {
        const page = await audit.list(
          { limit, ...window, ...(cursor === undefined ? {} : { cursor }) },
          'all',
        );
        ids.push(...page.items.map((i) => i.id));
        cursor = page.page.nextCursor;
        if (cursor === undefined) return ids;
        await between?.();
      }
      throw new Error('paging did not end');
    }

    it('walks every row once, in the database order, for any page size', async () => {
      const expected = await asSuper((c) =>
        rowsOf(
          c,
          `SELECT id FROM audit_log WHERE entity_type = 'pagerow' ORDER BY occurred_at DESC, id DESC`,
        ),
      );
      const everything = await collect(200);
      expect(everything).toEqual(expected.map((r) => r.id));
      expect(everything).toHaveLength(count);
      for (const size of [1, 2, 5, 7, 22, 23, 24]) {
        expect(await collect(size), `page size ${size}`).toEqual(everything);
      }
    });

    it('is not disturbed by rows added between pages', async () => {
      const everything = await collect(200);
      const walked = await collect(5, async () => {
        setClock('2027-03-01T12:00:00.000Z');
        await addPageRow();
      });
      // The new rows are the newest, so they sit before the cursor and are not shown again.
      expect(new Set(walked).size).toBe(walked.length);
      expect(walked).toEqual(everything);
    });

    it('keeps microsecond precision in the cursor', async () => {
      const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
      await asSuper(async (c) => {
        for (const [i, id] of ids.entries()) {
          await c.query(
            `INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, app, occurred_at)
             VALUES ($1, 'system', 'page.micro', 'micro', $2, 'server', $3::timestamptz)`,
            [id, randomUUID(), `2027-04-01T00:00:00.00000${i}Z`],
          );
        }
      });
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await audit.list(
          {
            limit: 1,
            entityType: 'micro',
            from: '2027-04-01T00:00:00Z',
            to: '2027-04-02T00:00:00Z',
            ...(cursor === undefined ? {} : { cursor }),
          },
          'all',
        );
        seen.push(...page.items.map((i) => i.id));
        cursor = page.page.nextCursor;
      } while (cursor !== undefined);
      // Newest first: the row with the most microseconds is first.
      expect(seen).toEqual([...ids].reverse());
    });

    it('works through HTTP with the opaque cursor', async () => {
      const query = `entityType=pagerow&from=${window.from}&to=${window.to}`;
      const first = (await (await get(`?limit=3&${query}`)).json()) as {
        items: { id: string }[];
        page: { nextCursor?: string };
      };
      expect(first.items).toHaveLength(3);
      const cursor = first.page.nextCursor ?? '';
      expect(cursor).toMatch(/^[A-Za-z0-9_-]{20,}$/);
      const second = await get(`?limit=3&${query}&cursor=${cursor}`);
      expect(second.status).toBe(200);
      const next = (await second.json()) as { items: { id: string }[] };
      expect(next.items.map((i) => i.id)).not.toContain(first.items[0]?.id);
    });
  });
});

describe('failures reveal nothing', () => {
  it('keeps err.detail, the failing row, the query and the secret out of the response and the logs', async () => {
    // What PostgreSQL itself says for this statement, as a reference of what must not appear.
    const nativeDetail = await asApp(async (c) => {
      try {
        await c.query(
          `INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, app, changes, occurred_at)
           VALUES ($1, 'system', 'probe.leak', 'probe', $2, 'server', $3::jsonb, now())`,
          [randomUUID(), randomUUID(), JSON.stringify({ password: LEAK_SECRET })],
        );
      } catch (err) {
        return (err as { detail?: string }).detail ?? '';
      }
      return '';
    });
    expect(nativeDetail).toContain(LEAK_SECRET);

    const res = await fetch(`${api.base}/test-only/audit/db-failure`);
    expect(res.status).toBe(500);
    const text = await res.text();
    const logs = api.capture.text;
    for (const haystack of [text, logs]) {
      expect(haystack).not.toContain(LEAK_SECRET);
      expect(haystack).not.toContain(nativeDetail);
      expect(haystack).not.toMatch(/Failing row/i);
      expect(haystack).not.toMatch(/insert into/i);
      expect(haystack).not.toMatch(/"detail"/);
    }
    // The failure itself is logged, by SQLSTATE and without values.
    expect(logs).toContain('23514');
  });

  it('does not put a value into the message of AuditRecordError', async () => {
    const secret = 'Canary-Value-5521';
    await expect(
      probe.createBranch(nextCode(), { changes: { code: { new: secret + 'x'.repeat(40) } } }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(AuditRecordError);
      expect((err as Error).message).not.toContain(secret);
      return true;
    });
  });
});

describe('a swallowed audit error still rolls the change back', () => {
  it('rolls back when the service catches the error of record() and returns normally', async () => {
    const code = nextCode();
    const before = (await auditRows()).length;
    await expect(
      probe.createBranch(code, {
        swallowAuditErrors: true,
        changes: { status: { new: 'exploded' } },
      }),
    ).rejects.toBeInstanceOf(TransactionPoisonedError);
    expect(await branchExists(code)).toBe(false);
    expect(await auditRows()).toHaveLength(before);
  });

  it('rolls back for a forged context and for a refused reason, even when swallowed', async () => {
    for (const options of [
      { context: { actorType: 'operator' } as unknown as AuditContext },
      { reason: 'password is hunter2' },
    ]) {
      const code = nextCode();
      await expect(
        probe.createBranch(code, { swallowAuditErrors: true, ...options }),
      ).rejects.toBeInstanceOf(TransactionPoisonedError);
      expect(await branchExists(code)).toBe(false);
    }
  });

  it('survives Promise.allSettled around the call', async () => {
    const code = nextCode();
    await expect(
      database.withTransaction({ isolation: 'read committed' }, async (tx) => {
        await tx.db.execute(
          sql`INSERT INTO branches (id, code, name) VALUES (${randomUUID()}, ${code}, 'B')`,
        );
        await Promise.allSettled([
          audit.record(tx, SystemActor.for('test-job'), {
            action: 'nothing.registered',
            entity: { type: 'branch', id: randomUUID() },
          }),
        ]);
      }),
    ).rejects.toBeInstanceOf(TransactionPoisonedError);
    expect(await branchExists(code)).toBe(false);
  });
});

describe('free text', () => {
  const probes = [
    'sk_live_a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
    'whsec_a1B2c3D4e5F6g7H8i9J0k1L2m3N4',
    'deadbeefdeadbeefdeadbeefdeadbeef',
    'my password is hunter2',
    'token=abc123',
    'Authorization: Basic dXNlcjpwYXNz',
    'x eyJhbGciOi.eyJzdWIi.sig',
    'otp seed JBSWY3DPEHPK3PXP',
    '\u200BBearer abc.def',
  ];

  it.each(probes)('refuses the reason %j and stores nothing', async (reason) => {
    const code = nextCode();
    await expect(probe.createBranch(code, { reason })).rejects.toMatchObject({
      code: 'reason_not_allowed',
    });
    expect(await branchExists(code)).toBe(false);
  });

  it.each(probes)('withholds the field value %j', async (value) => {
    const id = await probe.createBranch(nextCode(), { changes: { name: { new: value } } });
    const [row] = await auditRows('entity_id = $1', [id]);
    expect(row?.changes).toEqual({ name: { new: '[withheld]' } });
  });

  it.each(['Customer asked for refund', 'Nagbayad na si José, ibalik ang bayad', 'invoice 42'])(
    'keeps the legitimate reason %j',
    async (reason) => {
      const id = await probe.createBranch(nextCode(), { reason });
      const [row] = await auditRows('entity_id = $1', [id]);
      expect(row?.reason).toBe(reason);
    },
  );
});

describe('Unicode white space: TypeScript is at least as strict as the CHECK', () => {
  it.each([
    '\uFEFFeyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
    '\u00a0$argon2id$v=19$m=1$abc',
    'Bearer\u00a0x',
    '\u2003Bearer abc',
  ])('refuses %j in TypeScript whether or not the CHECK does', async (value) => {
    const doc = { name: { new: value } };
    expect(auditChangesAcceptable(doc)).toBe(false);
    const { rows } = await asApp((c) =>
      c.query('SELECT club_audit_changes_ok_3($1::jsonb) AS ok', [JSON.stringify(doc)]),
    );
    // Where PostgreSQL does not treat the character as white space it accepts what we refuse.
    // The reverse (PostgreSQL refuses, TypeScript accepts) must never happen.
    expect([true, false]).toContain((rows[0] as { ok: boolean }).ok);
  });
});

describe('ties in occurred_at', () => {
  it('orders by id inside one timestamp, page after page', async () => {
    audit.registry.register({ action: 'tie.row', entityType: 'tierow', fields: {} });
    setClock('2027-05-01T00:00:00.000Z');
    for (let i = 0; i < 30; i++) {
      await database.withTransaction({ isolation: 'read committed' }, (tx) =>
        audit.record(tx, SystemActor.for('test-job'), {
          action: 'tie.row',
          entity: { type: 'tierow', id: randomUUID() },
        }),
      );
    }
    // Every row has the same occurred_at. Only the id order separates them.
    const expected = (
      await asSuper((c) =>
        rowsOf(c, `SELECT id FROM audit_log WHERE entity_type = 'tierow' ORDER BY id DESC`),
      )
    ).map((r) => r.id);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await audit.list(
        { limit: 4, entityType: 'tierow', ...(cursor === undefined ? {} : { cursor }) },
        'all',
      );
      seen.push(...page.items.map((i) => i.id));
      cursor = page.page.nextCursor;
    } while (cursor !== undefined);
    expect(seen).toEqual(expected);
  });
});

describe('the endpoint with a narrower scope on the real controller', () => {
  it('applies branch filtering and 404 to the branches the caller holds audit.view in', async () => {
    const a = randomUUID();
    const b = randomUUID();
    await asSuper(async (c) => {
      for (const [id, code] of [
        [a, 'SCPA'],
        [b, 'SCPB'],
      ] as const) {
        await c.query(`INSERT INTO branches (id, code, name) VALUES ($1, $2, 'B')`, [id, code]);
      }
    });
    const ctx = AuditContexts.forPrincipal({
      actorType: 'operator',
      actorId: randomUUID(),
      app: 'manager_web',
    });
    audit.registry.register({ action: 'scope.row', entityType: 'scoperow', fields: {} });
    for (const branchId of [a, b, null]) {
      await database.withTransaction({ isolation: 'read committed' }, (tx) =>
        audit.record(tx, ctx, {
          action: 'scope.row',
          entity: { type: 'scoperow', id: randomUUID() },
          branchId,
        }),
      );
    }
    const narrow = await startApp({ scope: { branchIds: [a] } });
    const url = (q: string) => `${narrow.base}/audit-log?entityType=scoperow${q}`;
    const listed = (await (await fetch(url(''))).json()) as { items: { branchId?: string }[] };
    expect(listed.items.map((i) => i.branchId)).toEqual([a]);
    const outside = await fetch(url(`&branchId=${b}`));
    expect(outside.status).toBe(404);
    expect(await outside.json()).toMatchObject({ code: 'not_found' });
    expect((await fetch(url(`&branchId=${a}`))).status).toBe(200);
  });
});

describe('copies of the transaction object are the same transaction', () => {
  const badEntry = {
    action: 'nothing.registered',
    entity: { type: 'branch', id: randomUUID() },
  };
  const insertBranch = (tx: Transaction, code: string) =>
    tx.db.execute(
      sql`INSERT INTO branches (id, code, name) VALUES (${randomUUID()}, ${code}, 'B')`,
    );

  it.each([
    ['a spread copy', (tx: Transaction) => ({ ...tx })],
    ['a new wrapper around the same db', (tx: Transaction) => ({ db: tx.db })],
  ])('rolls back when the error is swallowed on %s', async (_name, copy) => {
    const code = nextCode();
    await expect(
      database.withTransaction({ isolation: 'read committed' }, async (tx) => {
        await insertBranch(tx, code);
        await audit.record(copy(tx), SystemActor.for('test-job'), badEntry).catch(() => undefined);
      }),
    ).rejects.toBeInstanceOf(TransactionPoisonedError);
    expect(await branchExists(code)).toBe(false);
  });

  it('refuses an object that is not a transaction of ours, and writes nothing', async () => {
    const before = (await auditRows()).length;
    await expect(
      audit.record({ db: {} } as unknown as Transaction, SystemActor.for('test-job'), {
        action: PROBE_ACTION,
        entity: { type: 'branch', id: randomUUID() },
      }),
    ).rejects.toMatchObject({ code: 'invalid_transaction' });
    expect(await auditRows()).toHaveLength(before);
  });
});

describe('retries', () => {
  it('commits exactly one audit row per operation when a deadlock forces a retry', async () => {
    const r1 = randomUUID();
    const r2 = randomUUID();
    await asSuper(async (c) => {
      for (const [id, code] of [
        [r1, 'DLK1'],
        [r2, 'DLK2'],
      ] as const) {
        await c.query(`INSERT INTO branches (id, code, name) VALUES ($1, $2, 'B')`, [id, code]);
      }
    });
    audit.registry.register({ action: 'deadlock.op', entityType: 'deadlockop', fields: {} });
    const context = SystemActor.for('test-job');
    let arrived = 0;
    let release: () => void = () => undefined;
    const both = new Promise<void>((resolve) => (release = resolve));
    const run = async (first: string, second: string, entityId: string) => {
      let attempts = 0;
      await database.withTransaction({ isolation: 'read committed' }, async (tx) => {
        attempts++;
        await tx.db.execute(sql`UPDATE branches SET name = 'first' WHERE id = ${first}`);
        if (attempts === 1) {
          // Both transactions hold their first row before either asks for the other: a deadlock.
          if (++arrived === 2) release();
          await both;
        }
        await audit.record(tx, context, {
          action: 'deadlock.op',
          entity: { type: 'deadlockop', id: entityId },
        });
        await tx.db.execute(sql`UPDATE branches SET name = 'second' WHERE id = ${second}`);
      });
      return attempts;
    };
    const idA = randomUUID();
    const idB = randomUUID();
    const attempts = await Promise.all([run(r1, r2, idA), run(r2, r1, idB)]);
    // One of them was the deadlock victim and ran twice.
    expect(attempts.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(3);
    for (const id of [idA, idB]) {
      expect(await auditRows('entity_id = $1', [id])).toHaveLength(1);
    }
  });
});

describe('withheld values and the HTTP answer for a secret in a reason', () => {
  it('records {old, new, changed: true} when both sides are withheld and differ', async () => {
    const id = await probe.createBranch(nextCode(), {
      changes: { name: { old: 'Bearer first', new: 'Bearer second' } },
    });
    const [row] = await auditRows('entity_id = $1', [id]);
    expect(row?.changes).toEqual({
      name: { old: '[withheld]', new: '[withheld]', changed: true },
    });
  });

  it('answers 422 reason_not_allowed, without echoing the reason', async () => {
    const res = await fetch(`${api.base}/test-only/audit/secret-reason`);
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({
      status: 422,
      code: 'reason_not_allowed',
      errors: [{ pointer: '/reason', code: 'invalid_value' }],
    });
    expect(text).not.toContain('hunter2');
    expect(api.capture.text).not.toContain('hunter2');
  });
});
