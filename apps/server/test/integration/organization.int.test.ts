/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- HTTP response bodies are JSON of unknown shape; each test checks the fields it needs (and the whole body against the contract schema). */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp } from '../../src/bootstrap/run.js';
import { loadConfig } from '../../src/common/config/config.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { DatabaseModule } from '../../src/db/index.js';
import { AuditModule } from '../../src/modules/audit/index.js';
import {
  AccessTokenPrincipalSource,
  AccessTokenService,
  AuthModule,
  PasswordHasher,
  loadAuthConfig,
} from '../../src/modules/auth/index.js';
import { OperatorsModule } from '../../src/modules/operators/index.js';
import { BranchUsageRegistry, OrganizationModule } from '../../src/modules/organization/index.js';
import { addressOf, captureLogger, validEnv } from '../helpers.js';
import { Sandbox, rowsOf } from './sandbox.js';

/**
 * P1-19: the organization and branches API against real PostgreSQL, through HTTP (harness as in
 * `permission-sets.int.test.ts`).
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
function expectContract(schema: string, value: unknown): void {
  const validate = ajv.getSchema(`api#/components/schemas/${schema}`);
  if (!validate) throw new Error(`contract schema ${schema} not found`);
  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}

const authEnv = {
  AUTH_JWT_SIGNING_KEY: 'Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa',
  AUTH_IDENTIFIER_HMAC_KEY: 'Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb',
  AUTH_ARGON2_MEMORY_KIB: '19456',
  AUTH_ARGON2_TIME_COST: '2',
  // A refresh right after sign-in is part of a test here.
  AUTH_REFRESH_MIN_ROTATION_SECONDS: '0',
};

const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$c29tZWhhc2hzb21laGFzaHNvbWVoYXNoc29tZQ';

let sandbox: Sandbox;
let app: INestApplication;
let base: string;
let asSuper: <T>(work: (c: Client) => Promise<T>) => Promise<T>;
let ownerSetId: string;
let counter = 0;
const name = (prefix: string) => `${prefix}${++counter}`;

beforeAll(async () => {
  sandbox = await Sandbox.create();
  asSuper = (work) => sandbox.as(sandbox.superUrl(), work);
  await sandbox.migrate(defaultMigrationsDir());
  const logged = captureLogger();
  app = await createApiApp(
    loadConfig({
      ...validEnv,
      DATABASE_URL: sandbox.appUrl(),
      NODE_ENV: 'test',
      LOG_LEVEL: 'debug',
      IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
    }),
    logged.logger,
    [
      DatabaseModule.register(),
      AuditModule.register(),
      AuthModule.register({ config: loadAuthConfig(authEnv) }),
      OperatorsModule.register(),
      OrganizationModule.register(),
    ],
    { principalSource: AccessTokenPrincipalSource },
  );
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${addressOf(app).port}/api/v1`;
  // Sign-in reads the organization (profile data).
  await q("INSERT INTO organization (id, name) VALUES (uuidv7(), 'Pixel Arena')");
  ownerSetId = (await q('SELECT id FROM permission_sets WHERE system_key = $1', ['owner']))[0]
    ?.id as string;
});
afterAll(async () => {
  await app?.close();
  await sandbox?.destroy();
});

// ---------------------------------------------------------------------------- helpers

const q = (text: string, values?: unknown[]) => asSuper((c) => rowsOf(c, text, values));

async function mkSet(label: string, permissions: string[]): Promise<string> {
  const id = (
    await q('INSERT INTO permission_sets (id, name) VALUES (uuidv7(), $1) RETURNING id', [
      name(label),
    ])
  )[0]?.id as string;
  for (const p of permissions) {
    await q(
      'INSERT INTO permission_set_items (permission_set_id, permission_key) VALUES ($1, $2)',
      [id, p],
    );
  }
  return id;
}

async function mkBranch(status = 'active'): Promise<string> {
  const code = `B${String(++counter).padStart(4, '0')}`;
  return (
    await q(
      'INSERT INTO branches (id, code, name, status) VALUES (uuidv7(), $1, $1, $2) RETURNING id',
      [code, status],
    )
  )[0]?.id as string;
}

async function mkOperator(
  username: string,
  options: { mustChange?: boolean; status?: string } = {},
): Promise<string> {
  return (
    await q(
      `INSERT INTO operators (id, username, display_name, password_hash, must_change_password, status)
       VALUES (uuidv7(), $1, $1, $2, $3, $4) RETURNING id`,
      [username, HASH, options.mustChange ?? false, options.status ?? 'active'],
    )
  )[0]?.id as string;
}

const assign = (operatorId: string, setId: string, branchId: string | null = null) =>
  q(
    'INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id) VALUES (uuidv7(), $1, $2, $3)',
    [operatorId, setId, branchId],
  );

async function mkWith(label: string, permissions: string[], branchId: string | null = null) {
  const id = await mkOperator(name(label));
  await assign(id, await mkSet(`${label}set`, permissions), branchId);
  return id;
}
const mkOwner = async (label = 'owner') => {
  const id = await mkOperator(name(label));
  await assign(id, ownerSetId);
  return id;
};

async function mkSession(
  operatorId: string,
  appName = 'manager_web',
  expiresInDays = 7,
  label = 'Test phone',
) {
  return (
    await q(
      `INSERT INTO operator_sessions (id, operator_id, app, device_label, refresh_token_hash, created_at,
                                      last_used_at, expires_at, absolute_expires_at)
       VALUES (uuidv7(), $1, $2, $5, $3, now(), now(), now() + make_interval(days => $4),
               now() + interval '30 days') RETURNING id`,
      [
        operatorId,
        appName,
        createHash('sha256').update(randomUUID()).digest('hex'),
        expiresInDays,
        label,
      ],
    )
  )[0]?.id as string;
}

const row = async (id: string) =>
  (await q('SELECT * FROM operators WHERE id = $1', [id]))[0] as Record<string, unknown>;
const version = async (id: string) => (await row(id)).version as number;
const liveSessions = async (id: string, appName?: string) =>
  Number(
    (
      await q(
        `SELECT count(*)::int AS n FROM operator_sessions
         WHERE operator_id = $1 AND revoked_at IS NULL AND ($2::text IS NULL OR app = $2)`,
        [id, appName ?? null],
      )
    )[0]?.n,
  );
const auditFor = (id: string, action?: string) =>
  q(
    `SELECT * FROM audit_log WHERE entity_id = $1 AND ($2::text IS NULL OR action = $2) ORDER BY occurred_at, id`,
    [id, action ?? null],
  );

/**
 * A signed access token for a caller, with a live session of their own (one per operator and app,
 * made when first needed and again after it was revoked) and their CURRENT auth_version. An operator
 * that does not exist, or whose session cannot be made (a disabled operator), gets a token whose
 * session is not live, which the guard answers with 401.
 */
const callerSessions = new Map<string, string>();
async function tokenFor(operatorId: string, appName: string): Promise<string> {
  const key = `${operatorId}:${appName}`;
  let sessionId = callerSessions.get(key);
  const live =
    sessionId !== undefined &&
    (
      await q(
        'SELECT 1 FROM operator_sessions WHERE id = $1 AND revoked_at IS NULL AND expires_at > now()',
        [sessionId],
      )
    ).length > 0;
  if (!live) {
    try {
      sessionId = await mkSession(operatorId, appName, 7, 'Caller');
    } catch {
      sessionId = randomUUID();
    }
    callerSessions.set(key, sessionId);
  }
  const authVersion = Number(
    (await q('SELECT auth_version FROM operators WHERE id = $1', [operatorId]))[0]?.auth_version ??
      1,
  );
  return app
    .get(AccessTokenService)
    .sign({ sub: operatorId, sid: sessionId as string, av: authVersion }, new Date()).token;
}

interface Reply {
  readonly status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper: bodies are checked per test
  readonly body: any;
  readonly headers: Headers;
}
async function call(
  method: string,
  path: string,
  options: { as?: string; app?: string; body?: unknown; key?: string | null } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.as !== undefined) {
    headers.authorization = `Bearer ${await tokenFor(options.as, options.app ?? 'manager_web')}`;
  }
  const isIdempotent = method === 'POST';
  if (isIdempotent && options.key !== null)
    headers['idempotency-key'] = options.key ?? randomUUID();
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text === '' ? undefined : (JSON.parse(text) as unknown),
    headers: res.headers,
  };
}

/** Holds the management lock (an advisory lock, see `lockManagement`) in a transaction of its own until `release` (a commit). */
async function holdLock(work?: (c: Client) => Promise<void>) {
  const client = await sandbox.superClient();
  await client.query('BEGIN');
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('club.management', 0))`);
  return {
    async release(): Promise<void> {
      if (work) await work(client);
      await client.query('COMMIT');
      await client.end();
    },
  };
}
async function waitUntilBlocked(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const waiting = await q(
      `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
       AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    );
    if (waiting.length > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('no request is waiting for the management lock');
}

const problem = (reply: Reply, status: number, code: string) => {
  expect(reply.status).toBe(status);
  expect(reply.body).toMatchObject({ status, code });
};

// ---------------------------------------------------------------------------- actors

let owner: string;
let admin: string; // all branches: organization.view + manage, branches.view + manage, operators.*
let viewer: string; // organization.view and branches.view, no manage
let nobody: string; // signed in, no access
let branchManager: string; // branches.view + manage for branch1 only
let branch1: string;
let branch2: string;

beforeAll(async () => {
  owner = await mkOwner('root');
  admin = await mkWith('admin', [
    'organization.view',
    'organization.manage',
    'branches.view',
    'branches.manage',
    'operators.view',
    'operators.manage',
    'mobile.use',
  ]);
  viewer = await mkWith('viewer', ['organization.view', 'branches.view']);
  nobody = await mkOperator(name('nobody'));
  branch1 = await mkBranch();
  branch2 = await mkBranch();
  branchManager = await mkWith('manager', ['branches.view', 'branches.manage'], branch1);
});

const org = async () => (await q('SELECT * FROM organization'))[0] as Record<string, unknown>;
const branchRow = async (id: string) =>
  (await q('SELECT * FROM branches WHERE id = $1', [id]))[0] as Record<string, unknown>;
const branchVersion = async (id: string) => (await branchRow(id)).version as number;
const patchOrg = async (body: Record<string, unknown>, as = admin) =>
  call('PATCH', '/organization', {
    as,
    body: { version: (await org()).version, ...body },
  });
const createBranch = (body: unknown, as = admin, key?: string | null) =>
  call('POST', '/branches', { as, body, ...(key === undefined ? {} : { key }) });
const archive = async (id: string, options: { as?: string; body?: object; key?: string } = {}) =>
  call('POST', `/branches/${id}/archive`, {
    as: options.as ?? admin,
    body: options.body ?? { version: await branchVersion(id) },
    ...(options.key === undefined ? {} : { key: options.key }),
  });
const newCode = () => `N${String(++counter).padStart(4, '0')}`;

const BAD_NAMES = [
  '',
  '   ',
  ' padded',
  'padded\u3000',
  'two  spaces',
  'ideographic\u3000\u3000spaces',
  'nul\u0000',
  'tab\t',
  'bidi\u202e',
  'zero\u200bwidth',
  'soft\u00adhyphen',
  'bom\ufeffx',
  'tag\u{e0041}',
  'lone\ud800',
  'x'.repeat(101),
];

// ---------------------------------------------------------------------------- organization

describe('GET and PATCH /organization', () => {
  it('rule-10 answers 401 without a sign-in and 403 without the permission', async () => {
    problem(await call('GET', '/organization'), 401, 'unauthenticated');
    problem(await call('GET', '/organization', { as: nobody }), 403, 'forbidden');
    problem(await patchOrg({ name: 'x1' }, viewer), 403, 'forbidden');
    problem(await call('GET', '/organization', { as: branchManager }), 403, 'forbidden');
  });

  it('returns the organization', async () => {
    const reply = await call('GET', '/organization', { as: viewer });
    expect(reply.status).toBe(200);
    expectContract('Organization', reply.body);
    expect(reply.body).toMatchObject({ currency: 'PHP', timeZone: 'Asia/Manila' });
    expect(reply.headers.get('cache-control')).toBe('no-store');
  });

  it('changes name, time zone and language, and audits the old and new values', async () => {
    const before = await org();
    const reply = await patchOrg({
      name: 'Bearer Bob',
      timeZone: 'Asia/Kolkata',
      defaultLocale: 'fil-PH',
    });
    expect(reply.status).toBe(200);
    expectContract('Organization', reply.body);
    expect(reply.body.version).toBe(Number(before.version) + 1);
    const log = await auditFor(before.id as string, 'organization.updated');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      actor_id: admin,
      changes: {
        timeZone: { old: 'Asia/Manila', new: 'Asia/Kolkata' },
        defaultLocale: { old: 'en', new: 'fil-PH' },
      },
    });
    // Nothing to change: no new version, no audit row. An old version is refused.
    const same = await patchOrg({ timeZone: 'Asia/Kolkata' });
    expect(same.body.version).toBe(reply.body.version);
    expect(await auditFor(before.id as string, 'organization.updated')).toHaveLength(1);
    problem(await patchOrg({ version: before.version, name: 'Other' }), 409, 'stale_version');
    for (const zone of ['UTC', 'Etc/GMT+8', 'Asia/Manila']) {
      expect((await patchOrg({ timeZone: zone })).status, zone).toBe(200);
    }
  });

  it('refuses what is not a time zone or a locale, and the currency, with 400', async () => {
    const before = await org();
    for (const timeZone of [
      'Mars/Olympus',
      'PST',
      '+08:00',
      'asia/manila',
      'Factory',
      'posixrules',
      'Asia/Manila ',
      'Asia/Ma\u0000nila',
      'A'.repeat(65),
      '',
    ]) {
      problem(await patchOrg({ timeZone }), 400, 'validation_failed');
    }
    for (const defaultLocale of ['EN', 'en_PH', 'english', 'en-ph', 'en\n']) {
      problem(await patchOrg({ defaultLocale }), 400, 'validation_failed');
    }
    for (const value of BAD_NAMES) {
      problem(await patchOrg({ name: value }), 400, 'validation_failed');
    }
    const currency = await patchOrg({ currency: 'USD' });
    problem(currency, 400, 'validation_failed');
    expect(currency.body.errors).toEqual([{ pointer: '/currency', code: 'unknown_field' }]);
    expect(await org()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------- branches

describe('branches', () => {
  it('rule-10 refuses each write and read without its permission', async () => {
    problem(await call('GET', '/branches'), 401, 'unauthenticated');
    problem(await call('GET', '/branches', { as: nobody }), 403, 'forbidden');
    problem(await createBranch({ code: 'ZZ', name: 'Z' }, viewer), 403, 'forbidden');
    problem(await createBranch({ code: 'ZZ', name: 'Z' }, branchManager), 403, 'forbidden');
    problem(
      await call('PATCH', `/branches/${branch1}`, { as: viewer, body: { version: 1 } }),
      403,
      'forbidden',
    );
    problem(await archive(branch1, { as: viewer }), 403, 'forbidden');
    // A branch manager cannot archive even their own branch.
    problem(await archive(branch1, { as: branchManager }), 403, 'forbidden');
  });

  it('shows an operator their own branches only; another branch answers like a missing one', async () => {
    const mine = await call('GET', '/branches', { as: branchManager });
    expect(mine.body.items.map((b: { id: string }) => b.id)).toEqual([branch1]);
    expectContract('BranchList', mine.body);
    expect((await call('GET', `/branches/${branch1}`, { as: branchManager })).status).toBe(200);
    const other = await call('GET', `/branches/${branch2}`, { as: branchManager });
    const missing = await call('GET', `/branches/${randomUUID()}`, { as: branchManager });
    problem(other, 404, 'not_found');
    expect(other.body).toEqual(missing.body);
    problem(
      await call('PATCH', `/branches/${branch2}`, {
        as: branchManager,
        body: { version: 1, name: 'Mine now' },
      }),
      404,
      'not_found',
    );
    problem(await call('GET', '/branches/not-an-id', { as: admin }), 404, 'not_found');
  });

  it('pages and filters the list', async () => {
    const first = await call('GET', '/branches?limit=1', { as: admin });
    expect(first.body.items).toHaveLength(1);
    const next = await call('GET', `/branches?limit=1&cursor=${first.body.page.nextCursor}`, {
      as: admin,
    });
    expect(next.body.items[0].id).not.toBe(first.body.items[0].id);
    const gone = await mkBranch('archived');
    const archived = await call('GET', '/branches?status=archived&limit=200', { as: admin });
    expect(archived.body.items.map((b: { id: string }) => b.id)).toContain(gone);
    problem(await call('GET', '/branches?status=gone', { as: admin }), 400, 'validation_failed');
  });

  it('creates once per key, audited, and refuses a taken code', async () => {
    const body = { code: newCode(), name: 'Makati' };
    const key = randomUUID();
    const reply = await createBranch(body, admin, key);
    expect(reply.status).toBe(201);
    expectContract('Branch', reply.body);
    const again = await createBranch(body, admin, key);
    expect([again.status, again.body]).toEqual([201, reply.body]);
    problem(await createBranch({ ...body, name: 'x' }, admin, key), 422, 'idempotency_key_reused');
    problem(await createBranch(body, admin, null), 400, 'idempotency_key_missing');
    problem(await createBranch(body), 409, 'branch_code_taken');
    const log = await auditFor(reply.body.id, 'branch.created');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actor_id: admin, branch_id: reply.body.id });
  });

  it('never turns a bad name or code into a 500', async () => {
    for (const value of BAD_NAMES) {
      problem(await createBranch({ code: newCode(), name: value }), 400, 'validation_failed');
      problem(
        await call('PATCH', `/branches/${branch1}`, {
          as: admin,
          body: { version: 1, name: value },
        }),
        400,
        'validation_failed',
      );
    }
    for (const code of ['A', 'a1', '-AB', 'AB CD', 'A'.repeat(17), 'AB\n']) {
      problem(await createBranch({ code, name: 'ok' }), 400, 'validation_failed');
    }
    // 100 code points outside the basic plane are a legal name.
    const wide = await createBranch({ code: newCode(), name: '\u{1F3AE}'.repeat(100) });
    expect(wide.status).toBe(201);
  });

  it('renames with a version check; the code cannot be sent', async () => {
    const v = await branchVersion(branch1);
    const reply = await call('PATCH', `/branches/${branch1}`, {
      as: branchManager,
      body: { version: v, name: 'Cubao' },
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ name: 'Cubao', version: v + 1 });
    expect(await auditFor(branch1, 'branch.updated')).toHaveLength(1);
    const stale = { version: v, name: 'Again' };
    problem(
      await call('PATCH', `/branches/${branch1}`, { as: admin, body: stale }),
      409,
      'stale_version',
    );
    problem(
      await call('PATCH', `/branches/${branch1}`, {
        as: admin,
        body: { version: v + 1, code: 'ZZ' },
      }),
      400,
      'validation_failed',
    );
  });

  it('refuses a write whose session ended while it waited for the lock', async () => {
    const actor = await mkWith('late', ['branches.manage']);
    const lock = await holdLock(async (c) => {
      await c.query('UPDATE operators SET auth_version = auth_version + 1 WHERE id = $1', [actor]);
    });
    const code = newCode();
    const pending = createBranch({ code, name: 'Late' }, actor);
    await waitUntilBlocked();
    await lock.release();
    problem(await pending, 401, 'unauthenticated');
    expect(await q('SELECT 1 FROM branches WHERE code = $1', [code])).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------- archive

describe('POST /branches/{id}/archive', () => {
  it('archives once, keeps the row and its assignments, and audits the reason', async () => {
    const id = await mkBranch();
    const worker = await mkWith('cashier', ['branches.view'], id);
    const versionBefore = await version(worker);
    const authBefore = Number((await row(worker)).auth_version);
    const key = randomUUID();
    const body = { version: 1, reason: 'Lease ended' };
    const reply = await archive(id, { body, key });
    expect(reply.status).toBe(200);
    expectContract('Branch', reply.body);
    expect(reply.body).toMatchObject({ status: 'archived', version: 2 });
    expect((await archive(id, { body, key })).body).toEqual(reply.body);
    const log = await auditFor(id, 'branch.archived');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ reason: 'Lease ended', branch_id: id });
    expect(await q('SELECT 1 FROM operator_assignments WHERE branch_id = $1', [id])).toHaveLength(
      1,
    );
    expect(Number((await row(worker)).auth_version)).toBe(authBefore + 1);
    expect(await version(worker)).toBe(versionBefore);
    problem(await call('GET', `/branches/${id}`, { as: worker }), 403, 'forbidden');
    problem(await archive(id), 409, 'branch_already_archived');
    problem(await archive(id, { body: { version: 1 } }), 409, 'stale_version');
    problem(await archive(randomUUID(), { body: { version: 1 } }), 404, 'not_found');
  });

  it('refuses a reason that holds a secret or is not text, without a 500', async () => {
    const id = await mkBranch();
    problem(
      await archive(id, { body: { version: 1, reason: 'password: hunter2hunter2' } }),
      422,
      'reason_not_allowed',
    );
    for (const reason of ['', '  ', 'a\u0000', 'x'.repeat(501), 'lone\ud800']) {
      problem(await archive(id, { body: { version: 1, reason } }), 400, 'validation_failed');
    }
    expect((await branchRow(id)).status).toBe('active');
  });

  it('ends mobile sessions of operators who only held mobile.use there', async () => {
    const id = await mkBranch();
    const only = await mkWith('mobileonly', ['mobile.use'], id);
    const both = await mkWith('mobileboth', ['mobile.use'], id);
    await assign(both, await mkSet('other', ['mobile.use']), branch1);
    for (const operator of [only, both]) {
      await mkSession(operator, 'manager_mobile');
      await mkSession(operator, 'manager_web');
    }
    expect((await archive(id)).status).toBe(200);
    expect(await liveSessions(only, 'manager_mobile')).toBe(0);
    expect(await liveSessions(only, 'manager_web')).toBe(1);
    expect(await liveSessions(both, 'manager_mobile')).toBe(1);
    const [entry] = await auditFor(id, 'branch.archived');
    expect(entry?.changes).toMatchObject({
      holderCount: { new: 2 },
      sessionsRevokedCount: { new: 1 },
    });
  });

  it('rule-10 records every operator who lost access, in rows that fit the field', async () => {
    const id = await mkBranch();
    const setId = await mkSet('crowd', ['branches.view']);
    const holders: string[] = [];
    for (let i = 0; i < 95; i++) {
      const operator = await mkOperator(name('crowd'));
      await assign(operator, setId, id);
      holders.push(operator);
    }
    expect((await archive(id, { body: { version: 1, reason: 'Closed' } })).status).toBe(200);
    const log = (await auditFor(id, 'branch.archived')) as unknown as {
      reason: string;
      changes: { holderCount?: { new: number }; holderIds: { old: string } };
    }[];
    expect(log).toHaveLength(3);
    expect(log.every((entry) => entry.reason === 'Closed')).toBe(true);
    expect(log.flatMap((entry) => entry.changes.holderCount?.new ?? [])).toEqual([95]);
    const recorded = log.flatMap((entry) => entry.changes.holderIds.old.split(','));
    expect(recorded.sort()).toEqual(holders.sort());
  });

  it('refuses with branch_in_use while a registered check says so', async () => {
    const id = await mkBranch();
    let open = true;
    app
      .get(BranchUsageRegistry)
      .register((_tx, branchId) => Promise.resolve(open && branchId === id));
    problem(await archive(id), 409, 'branch_in_use');
    expect((await branchRow(id)).status).toBe('active');
    expect(await auditFor(id, 'branch.archived')).toHaveLength(0);
    open = false;
    expect((await archive(id)).status).toBe(200);
  });

  it('keeps one active branch when the last two are archived at once', async () => {
    const [a, b] = [await mkBranch(), await mkBranch()];
    await q("UPDATE branches SET status = 'archived' WHERE id <> ALL($1::uuid[])", [[a, b]]);
    const replies = await Promise.all([archive(a), archive(b)]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(replies.find((r) => r.status === 409)?.body.code).toBe('last_branch_required');
    expect(await q("SELECT 1 FROM branches WHERE status = 'active'")).toHaveLength(1);
    await q("UPDATE branches SET status = 'active' WHERE id = ANY($1::uuid[])", [
      [branch1, branch2],
    ]);
  });

  it('an assignment racing an archive behaves as one of the two orders', async () => {
    for (let i = 0; i < 6; i++) {
      const id = await mkBranch();
      const worker = await mkOperator(name('racer'));
      await mkSession(worker, 'manager_mobile');
      const setId = await mkSet('race', ['mobile.use']);
      const assignCall = () =>
        call('PUT', `/operators/${worker}/assignments`, {
          as: owner,
          body: { version: 1, assignments: [{ permissionSetId: setId, branchId: id }] },
        });
      const [assigned, archived] = await Promise.all([assignCall(), archive(id, { as: owner })]);
      expect(archived.status).toBe(200);
      expect([200, 400]).toContain(assigned.status);
      // Assigned first: the archive took the permission away again. Refused: nothing was given.
      const [entry] = await auditFor(id, 'branch.archived');
      expect(entry?.changes).toMatchObject({
        holderCount: { new: assigned.status === 200 ? 1 : 0 },
      });
      if (assigned.status === 200) {
        expect(await liveSessions(worker, 'manager_mobile')).toBe(0);
      }
    }
  });
});

// ---------------------------------------------------------------------------- refresh (P1-37)

describe('mobile refresh and archived branches', () => {
  it('rule-10 ignores mobile.use held only on an archived branch, as login does', async () => {
    const id = await mkBranch();
    const username = name('phone');
    const password = 'correct horse battery staple';
    const operator = await mkOperator(username);
    await q('UPDATE operators SET password_hash = $2 WHERE id = $1', [
      operator,
      await app.get(PasswordHasher).hash(password),
    ]);
    await assign(operator, await mkSet('phone', ['mobile.use']), id);
    const login = () =>
      call('POST', '/auth/mobile/login', { key: null, body: { username, password } });
    const signedIn = await login();
    expect(signedIn.status).toBe(200);
    // Archived behind the back of the API, so that the session is still live at refresh.
    await q("UPDATE branches SET status = 'archived' WHERE id = $1", [id]);
    const refreshed = await call('POST', '/auth/mobile/refresh', {
      key: null,
      body: { refreshToken: signedIn.body.refreshToken },
    });
    problem(refreshed, 401, 'refresh_token_invalid');
    expect(await liveSessions(operator, 'manager_mobile')).toBe(0);
    expect((await login()).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------- P1-37

describe('an archived branch is not renamed (P1-37)', () => {
  it('rule-10 answers 409 branch_already_archived and changes and audits nothing', async () => {
    const boss = await mkOperator(name('boss'));
    await assign(boss, await mkSet('boss', ['branches.manage']));
    const id = await mkBranch('archived');
    const [before] = await q('SELECT * FROM branches WHERE id = $1', [id]);
    const rename = (version: number) =>
      call('PATCH', `/branches/${id}`, { as: boss, body: { version, name: 'New name' } });
    problem(await rename(before?.version as number), 409, 'branch_already_archived');
    expect((await q('SELECT * FROM branches WHERE id = $1', [id]))[0]).toEqual(before);
    expect(await q('SELECT 1 FROM audit_log WHERE entity_id = $1', [id])).toEqual([]);
  });
});
