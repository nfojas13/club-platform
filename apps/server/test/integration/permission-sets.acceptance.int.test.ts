/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- HTTP response bodies are JSON of unknown shape; each test checks the fields it needs (and bodies against the contract schema). */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { OWNER_ONLY_PERMISSION_KEYS, PERMISSION_KEYS } from '@club/contracts';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runApi } from '../../src/bootstrap/run.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { AccessTokenService } from '../../src/modules/auth/index.js';
import { freePort, validEnv } from '../helpers.js';
import { Sandbox, rowsOf } from './sandbox.js';

/**
 * P1-18 acceptance tests: the permission sets API, written from docs/PLAN.md (P1-18), spec rules
 * 10 (append-only audit trail) and 11 (double submits, concurrent edits), the contract
 * (/permissions, /permission-sets) and ADR 0007 / 0017. The application is started the way
 * production starts it (`runApi`), so the tests do not depend on how the module is wired.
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

const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$c29tZWhhc2hzb21laGFzaHNvbWVoYXNoc29tZQ';
const ALL_KEYS = [...PERMISSION_KEYS] as string[];

let sandbox: Sandbox;
let app: INestApplication;
let internalApp: INestApplication;
let base: string;
let ownerSetId: string;
let counter = 0;
const name = (prefix: string) => `${prefix}${++counter}`;
const asSuper = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.superUrl(), work);
const q = (text: string, values?: unknown[]) => asSuper((c) => rowsOf(c, text, values));

// ---------------------------------------------------------------------------- shared actors

let owner: string;
let admin: string; // operators.view + permission_sets.manage + hosts.view + mobile.use, all branches
let assigner: string; // operators.view + operators.manage + hosts.view, all branches
let viewer: string; // operators.view only
let plain: string; // hosts.view only
let branchAdmin: string; // operators.view + permission_sets.manage, one branch only
let branch1: string;

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  const port = await freePort();
  const errors: string[] = [];
  const running = await runApi({
    env: {
      ...validEnv,
      DATABASE_URL: sandbox.appUrl(),
      NODE_ENV: 'test',
      API_PORT: String(port),
      INTERNAL_PORT: String(await freePort()),
      LOG_LEVEL: 'silent',
      TRUST_PROXY: 'false',
      AUTH_JWT_SIGNING_KEY: 'Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa',
      AUTH_IDENTIFIER_HMAC_KEY: 'Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb',
      AUTH_ARGON2_MEMORY_KIB: '19456',
      AUTH_ARGON2_TIME_COST: '2',
      IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
    },
    proc: { on: () => undefined, exit: () => undefined },
    withDatabase: true,
    withAuth: true,
    stderr: (text: string) => void errors.push(text),
  });
  if (!running) throw new Error(`the API did not start: ${errors.join('')}`);
  app = running.app;
  internalApp = running.internalApp;
  base = `http://127.0.0.1:${running.port}/api/v1`;

  await q("INSERT INTO organization (id, name) VALUES (uuidv7(), 'Pixel Arena')");
  ownerSetId = (await q("SELECT id FROM permission_sets WHERE system_key = 'owner'"))[0]
    ?.id as string;
  owner = await mkOperator(name('root'));
  await assign(owner, ownerSetId);
  admin = await mkWith('admin', [
    'operators.view',
    'permission_sets.manage',
    'hosts.view',
    'mobile.use',
  ]);
  assigner = await mkWith('assigner', ['operators.view', 'operators.manage', 'hosts.view']);
  viewer = await mkWith('viewer', ['operators.view']);
  plain = await mkWith('plain', ['hosts.view']);
  branch1 = await mkBranch();
  branchAdmin = await mkWith(
    'branchadmin',
    ['operators.view', 'permission_sets.manage', 'hosts.view'],
    branch1,
  );
});
afterAll(async () => {
  await app?.close();
  await internalApp?.close();
  await sandbox?.destroy();
});

// ---------------------------------------------------------------------------- seeding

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

async function mkBranch(): Promise<string> {
  const code = `B${String(++counter).padStart(4, '0')}`;
  return (
    await q('INSERT INTO branches (id, code, name) VALUES (uuidv7(), $1, $1) RETURNING id', [code])
  )[0]?.id as string;
}

async function mkOperator(username: string, mustChange = false): Promise<string> {
  return (
    await q(
      `INSERT INTO operators (id, username, display_name, password_hash, must_change_password)
       VALUES (uuidv7(), $1, $1, $2, $3) RETURNING id`,
      [username, HASH, mustChange],
    )
  )[0]?.id as string;
}

async function assign(operatorId: string, setId: string, branchId: string | null = null) {
  await q(
    'INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id) VALUES (uuidv7(), $1, $2, $3)',
    [operatorId, setId, branchId],
  );
}

async function mkWith(label: string, permissions: string[], branchId: string | null = null) {
  const id = await mkOperator(name(label));
  await assign(id, await mkSet(`${label}set`, permissions), branchId);
  return id;
}

async function mkSession(operatorId: string, appName = 'manager_web'): Promise<string> {
  return (
    await q(
      `INSERT INTO operator_sessions (id, operator_id, app, device_label, refresh_token_hash, created_at,
                                      last_used_at, expires_at, absolute_expires_at)
       VALUES (uuidv7(), $1, $2, 'Test', $3, now(), now(), now() + interval '7 days',
               now() + interval '30 days') RETURNING id`,
      [operatorId, appName, createHash('sha256').update(randomUUID()).digest('hex')],
    )
  )[0]?.id as string;
}

// ---------------------------------------------------------------------------- state readers

interface StoredSet {
  readonly name: string;
  readonly version: number;
  readonly permissions: string[];
}
async function stored(id: string): Promise<StoredSet | undefined> {
  const set = (await q('SELECT name, version FROM permission_sets WHERE id = $1', [id]))[0];
  if (!set) return undefined;
  const items = await q(
    'SELECT permission_key FROM permission_set_items WHERE permission_set_id = $1',
    [id],
  );
  return {
    name: set.name as string,
    version: set.version as number,
    permissions: items.map((i) => i.permission_key as string).sort(),
  };
}
const byName = (setName: string) =>
  q('SELECT id FROM permission_sets WHERE lower(name) = lower($1)', [setName]);
const version = async (operatorId: string) =>
  (await q('SELECT version FROM operators WHERE id = $1', [operatorId]))[0]?.version as number;
const setsOf = async (operatorId: string) =>
  (
    await q('SELECT permission_set_id AS s FROM operator_assignments WHERE operator_id = $1', [
      operatorId,
    ])
  ).map((r) => r.s as string);
const auditFor = (entityId: string, action?: string) =>
  q(
    'SELECT * FROM audit_log WHERE entity_id = $1 AND ($2::text IS NULL OR action = $2) ORDER BY occurred_at, id',
    [entityId, action ?? null],
  );
const setAuditCount = async () =>
  Number(
    (await q(`SELECT count(*)::int AS n FROM audit_log WHERE action LIKE 'permission\\_set.%'`))[0]
      ?.n,
  );

// ---------------------------------------------------------------------------- HTTP

const callerSessions = new Map<string, string>();
async function tokenFor(operatorId: string, appName: string): Promise<string> {
  const key = `${operatorId}:${appName}`;
  let sessionId = callerSessions.get(key);
  const live =
    sessionId !== undefined &&
    (await q('SELECT 1 FROM operator_sessions WHERE id = $1 AND revoked_at IS NULL', [sessionId]))
      .length > 0;
  if (!live) {
    sessionId = await mkSession(operatorId, appName);
    callerSessions.set(key, sessionId);
  }
  const authVersion = Number(
    (await q('SELECT auth_version FROM operators WHERE id = $1', [operatorId]))[0]?.auth_version,
  );
  return app
    .get(AccessTokenService, { strict: false })
    .sign({ sub: operatorId, sid: sessionId as string, av: authVersion }, new Date()).token;
}

interface Reply {
  readonly status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test helper: bodies are checked per test
  readonly body: any;
  readonly headers: Headers;
}
interface CallOptions {
  as?: string;
  app?: string;
  body?: unknown;
  key?: string | null;
}
async function call(method: string, path: string, options: CallOptions = {}): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.as !== undefined) {
    headers.authorization = `Bearer ${await tokenFor(options.as, options.app ?? 'manager_web')}`;
  }
  if (method === 'POST' && options.key !== null) {
    headers['idempotency-key'] = options.key ?? randomUUID();
  }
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

const create = (
  as: string | undefined,
  body: unknown,
  extra: { key?: string | null; app?: string } = {},
) => call('POST', '/permission-sets', { ...(as === undefined ? {} : { as }), body, ...extra });
const patch = (as: string | undefined, id: string, body: unknown) =>
  call('PATCH', `/permission-sets/${id}`, { ...(as === undefined ? {} : { as }), body });
const remove = (as: string | undefined, id: string, v: number | string) =>
  call('DELETE', `/permission-sets/${id}?version=${v}`, as === undefined ? {} : { as });
const putAssignments = (as: string, target: string, v: number, setIds: string[]) =>
  call('PUT', `/operators/${target}/assignments`, {
    as,
    body: { version: v, assignments: setIds.map((permissionSetId) => ({ permissionSetId })) },
  });

const problem = (reply: Reply, status: number, code: string) => {
  expect({ status: reply.status, code: reply.body?.code }).toEqual({ status, code });
};
const noStore = (reply: Reply) => {
  expect(reply.headers.get('cache-control')).toBe('no-store');
  expect(reply.headers.get('pragma')).toBe('no-cache');
};

// ---------------------------------------------------------------------------- management lock

/** Holds the management lock (shared with the operators API) until `release` (a commit). */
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
async function waitForWaiters(count: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const waiting = await q(
      `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
       AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    );
    if (waiting.length >= count) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`fewer than ${count} requests are waiting for the management lock`);
}
/**
 * Sends `first`, then `second`, while the lock is held. PostgreSQL grants the lock in the order of
 * the queue, so this is the serial order first-then-second, without depending on timing.
 */
async function inOrder(
  first: () => Promise<Reply>,
  second: () => Promise<Reply>,
): Promise<[Reply, Reply]> {
  const held = await holdLock();
  let a: Promise<Reply> | undefined;
  let b: Promise<Reply> | undefined;
  try {
    a = first();
    await waitForWaiters(1);
    b = second();
    await waitForWaiters(2);
  } finally {
    await held.release();
  }
  return Promise.all([a, b]);
}
/** Sends the request while the lock is held, lets `change` happen meanwhile, then releases. */
async function afterChange(
  send: () => Promise<Reply>,
  change: (c: Client) => Promise<void>,
): Promise<Reply> {
  const held = await holdLock(change);
  let pending: Promise<Reply> | undefined;
  try {
    pending = send();
    await waitForWaiters(1);
  } finally {
    await held.release();
  }
  return pending;
}

// ============================================================================ access

describe('access: every permission-set endpoint is enforced in the API', () => {
  const endpoints: {
    title: string;
    write: boolean;
    send: (as: string | undefined, setId: string) => Promise<Reply>;
  }[] = [
    {
      title: 'GET /permissions',
      write: false,
      send: (as) => call('GET', '/permissions', as === undefined ? {} : { as }),
    },
    {
      title: 'GET /permission-sets',
      write: false,
      send: (as) => call('GET', '/permission-sets', as === undefined ? {} : { as }),
    },
    {
      title: 'POST /permission-sets',
      write: true,
      send: (as) => create(as, { name: name('access'), permissions: [] }),
    },
    {
      title: 'PATCH /permission-sets/{id}',
      write: true,
      send: (as, id) => patch(as, id, { version: 1, name: name('access') }),
    },
    {
      title: 'DELETE /permission-sets/{id}',
      write: true,
      send: (as, id) => remove(as, id, 1),
    },
  ];

  describe.each(endpoints)('$title', ({ send, write }) => {
    let target: string;
    let before: StoredSet | undefined;
    let setsBefore: number;
    let auditsBefore: number;
    const setCount = async () =>
      Number((await q('SELECT count(*)::int AS n FROM permission_sets'))[0]?.n);
    const arrange = async () => {
      target = await mkSet('guarded', []);
      before = await stored(target);
      setsBefore = await setCount();
      auditsBefore = await setAuditCount();
    };
    const untouched = async () => {
      expect(await stored(target)).toEqual(before);
      expect(await setAuditCount()).toBe(auditsBefore);
    };

    it('signed out: 401 unauthenticated, nothing changes', async () => {
      await arrange();
      problem(await send(undefined, target), 401, 'unauthenticated');
      await untouched();
      expect(await setCount()).toBe(setsBefore);
    });

    it('without the permission: 403 forbidden, nothing changes', async () => {
      await arrange();
      // Writers: a viewer (operators.view) and an operators.manage holder. Readers: hosts.view only.
      for (const who of write ? [viewer, assigner, plain] : [plain]) {
        const at = await setCount();
        problem(await send(who, target), 403, 'forbidden');
        expect(await setCount()).toBe(at);
      }
      await untouched();
    });

    it('a holder in one branch only: 403 forbidden (organization scope)', async () => {
      await arrange();
      const at = await setCount();
      problem(await send(branchAdmin, target), 403, 'forbidden');
      expect(await setCount()).toBe(at);
      await untouched();
    });

    it('a caller who must change their password: 403 password_change_required', async () => {
      await arrange();
      const fresh = await mkOperator(name('fresh'), true);
      await assign(fresh, ownerSetId);
      const at = await setCount();
      problem(await send(fresh, target), 403, 'password_change_required');
      expect(await setCount()).toBe(at);
      await untouched();
    });
  });

  it('rule-10 permission_sets.manage alone is enough to write; operators.view is what reads', async () => {
    const only = await mkWith('only', ['permission_sets.manage']);
    const created = await create(only, { name: name('only'), permissions: [] });
    expect(created.status).toBe(201);
    problem(await call('GET', '/permission-sets', { as: only }), 403, 'forbidden');
  });
});

// ============================================================================ reading

describe('reading sets and the catalogue', () => {
  it('lists every catalogue key, in pages, as the contract says', async () => {
    const reply = await call('GET', '/permissions?limit=200', { as: viewer });
    expect(reply.status).toBe(200);
    noStore(reply);
    expectContract('PermissionCatalogue', reply.body);
    expect(reply.body.items.map((i: { key: string }) => i.key).sort()).toEqual(
      [...ALL_KEYS].sort(),
    );
  });

  it('lists sets with their permissions and version, and pages without repeating', async () => {
    const id = await mkSet('listed', ['hosts.view', 'mobile.use']);
    const all = await call('GET', '/permission-sets?limit=200', { as: viewer });
    expect(all.status).toBe(200);
    noStore(all);
    expectContract('PermissionSetList', all.body);
    const mine = all.body.items.find((s: { id: string }) => s.id === id);
    expect([...mine.permissions].sort()).toEqual(['hosts.view', 'mobile.use']);
    expect(mine.version).toBe(1);
    expect(mine.systemKey).toBeUndefined();

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page: Reply = await call(
        'GET',
        `/permission-sets?limit=3${cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
        { as: viewer },
      );
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((s: { id: string }) => s.id));
      cursor = page.body.page.nextCursor as string | undefined;
    } while (cursor !== undefined && seen.length < 1000);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toContain(id);
    expect(seen).toContain(ownerSetId);
  });
});

// ============================================================================ create

describe('criterion 1: sets can be created', () => {
  it('creates a set: 201, contract body, stored, readable in the list', async () => {
    const setName = name('Cashier');
    const reply = await create(admin, { name: setName, permissions: ['hosts.view', 'mobile.use'] });
    expect(reply.status).toBe(201);
    noStore(reply);
    expectContract('PermissionSet', reply.body);
    expect(reply.body).toMatchObject({ name: setName, version: 1 });
    expect(reply.body.systemKey).toBeUndefined();
    expect([...reply.body.permissions].sort()).toEqual(['hosts.view', 'mobile.use']);
    expect(await stored(reply.body.id)).toEqual({
      name: setName,
      version: 1,
      permissions: ['hosts.view', 'mobile.use'],
    });
    const list = await call('GET', '/permission-sets?limit=200', { as: viewer });
    expect(list.body.items.map((s: { id: string }) => s.id)).toContain(reply.body.id);
  });

  it('creates an empty set, and an owner can create a set with every key', async () => {
    const empty = await create(admin, { name: name('Empty'), permissions: [] });
    expect(empty.status).toBe(201);
    expect(empty.body.permissions).toEqual([]);
    const full = await create(owner, { name: name('Everything'), permissions: ALL_KEYS });
    expect(full.status).toBe(201);
    expect((await stored(full.body.id))?.permissions).toEqual([...ALL_KEYS].sort());
  });

  it('409 permission_set_name_taken without regard to case, also for the Owner name', async () => {
    const setName = name('Unique');
    expect((await create(admin, { name: setName, permissions: [] })).status).toBe(201);
    for (const taken of [setName, setName.toUpperCase(), 'Owner', 'oWnEr']) {
      problem(
        await create(admin, { name: taken, permissions: [] }),
        409,
        'permission_set_name_taken',
      );
    }
    expect(await byName(setName)).toHaveLength(1);
    expect(await byName('owner')).toHaveLength(1);
  });

  it('two creations of one name at the same moment: one 201, one 409', async () => {
    for (let round = 0; round < 5; round++) {
      const setName = name('SameName');
      const replies = await Promise.all([
        create(admin, { name: setName, permissions: [] }),
        create(owner, { name: setName.toUpperCase(), permissions: [] }),
      ]);
      expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await byName(setName)).toHaveLength(1);
    }
  });

  it('refuses bad bodies with 400 validation_failed and creates nothing', async () => {
    const marker = name('Bad');
    const bodies: unknown[] = [
      {},
      { name: marker },
      { permissions: [] },
      { name: '', permissions: [] },
      { name: 'x'.repeat(101), permissions: [] },
      { name: `${marker}\u0007`, permissions: [] },
      { name: `${marker}\u202e`, permissions: [] },
      { name: marker, permissions: 'hosts.view' },
      { name: marker, permissions: [1] },
      { name: marker, permissions: ['hosts.view', 'hosts.view'] },
      { name: marker, permissions: [], systemKey: 'owner' },
      { name: marker, permissions: [], id: randomUUID() },
      { name: marker, permissions: [], version: 5 },
    ];
    const count = async () =>
      Number((await q('SELECT count(*)::int AS n FROM permission_sets'))[0]?.n);
    const before = await count();
    for (const body of bodies) {
      const reply = await create(owner, body);
      expect({ body, status: reply.status, code: reply.body?.code }).toEqual({
        body,
        status: 400,
        code: 'validation_failed',
      });
    }
    expect(await count()).toBe(before);
  });

  it('unusual but contract-valid names never give a server error', async () => {
    for (const setName of [
      '   ',
      'Password reset desk',
      'token=abc123',
      "Robert'); DROP TABLE x;--",
    ]) {
      const reply = await create(admin, { name: setName, permissions: [] });
      expect({ setName, fine: reply.status < 500 }).toEqual({ setName, fine: true });
    }
  });
});

// ============================================================================ unknown keys

describe('criterion 3: unknown permission keys are refused', () => {
  const unknown = [
    'hosts.fly',
    'owner.everything',
    'HOSTS.VIEW',
    'hosts.view ',
    'hosts.*',
    '*',
    '',
  ];

  it.each(unknown)('create with %j: 400 validation_failed, nothing stored', async (key) => {
    const setName = name('Unknown');
    const reply = await create(owner, { name: setName, permissions: ['hosts.view', key] });
    problem(reply, 400, 'validation_failed');
    expect(
      (reply.body.errors as { pointer: string; code: string }[]).some(
        (e) => e.pointer.startsWith('/permissions') && e.code === 'invalid_value',
      ),
      JSON.stringify(reply.body.errors),
    ).toBe(true);
    expect(await byName(setName)).toEqual([]);
  });

  it.each(unknown)('update with %j: 400 validation_failed, set unchanged', async (key) => {
    const id = await mkSet('unkupd', ['hosts.view']);
    const before = await stored(id);
    problem(
      await patch(owner, id, { version: 1, permissions: ['mobile.use', key] }),
      400,
      'validation_failed',
    );
    expect(await stored(id)).toEqual(before);
    expect(await auditFor(id)).toEqual([]);
  });
});

// ============================================================================ edit

describe('criterion 1: sets can be edited', () => {
  it('renames without touching permissions, then replaces permissions without touching the name', async () => {
    const id = await mkSet('edit', ['hosts.view']);
    const newName = name('Renamed');
    const renamed = await patch(admin, id, { version: 1, name: newName });
    expect(renamed.status).toBe(200);
    noStore(renamed);
    expectContract('PermissionSet', renamed.body);
    expect(renamed.body).toMatchObject({ id, name: newName, version: 2 });
    expect(renamed.body.permissions).toEqual(['hosts.view']);

    const changed = await patch(admin, id, { version: 2, permissions: ['mobile.use'] });
    expect(changed.status).toBe(200);
    expectContract('PermissionSet', changed.body);
    expect(changed.body).toMatchObject({
      name: newName,
      version: 3,
      permissions: ['mobile.use'],
    });
    expect(await stored(id)).toEqual({ name: newName, version: 3, permissions: ['mobile.use'] });

    const emptied = await patch(admin, id, { version: 3, permissions: [] });
    expect(emptied.status).toBe(200);
    expect(await stored(id)).toEqual({ name: newName, version: 4, permissions: [] });
  });

  it('409 permission_set_name_taken on rename; changing only the case of its own name is allowed', async () => {
    const first = await mkSet('TakenA', []);
    const second = await mkSet('TakenB', []);
    const firstName = (await stored(first))?.name as string;
    for (const taken of [firstName.toUpperCase(), 'owner']) {
      problem(
        await patch(admin, second, { version: 1, name: taken }),
        409,
        'permission_set_name_taken',
      );
    }
    expect((await stored(second))?.version).toBe(1);
    const own = await patch(admin, first, { version: 1, name: firstName.toUpperCase() });
    expect(own.status).toBe(200);
    expect(own.body.name).toBe(firstName.toUpperCase());
  });

  it('404 for an unknown or malformed id; 400 for a bad body', async () => {
    problem(await patch(admin, randomUUID(), { version: 1, name: 'Z' }), 404, 'not_found');
    problem(await patch(admin, 'not-a-uuid', { version: 1, name: 'Z' }), 404, 'not_found');
    const id = await mkSet('badpatch', ['hosts.view']);
    for (const body of [
      { name: 'No version' },
      { version: '1', name: 'x' },
      { version: 1, name: '' },
      { version: 1, name: 'x'.repeat(101) },
      { version: 1, permissions: null },
      { version: 1, permissions: ['hosts.view', 'hosts.view'] },
      { version: 1, systemKey: 'owner' },
    ]) {
      const reply = await patch(admin, id, body);
      expect({ body, status: reply.status }).toEqual({ body, status: 400 });
    }
    expect((await stored(id))?.version).toBe(1);
  });

  it('a change applies at once to every operator who has the set', async () => {
    const set = await mkSet('live', ['hosts.view']);
    const holder = await mkOperator(name('holder'));
    await assign(holder, set);
    problem(await call('GET', '/permission-sets', { as: holder }), 403, 'forbidden');
    expect(
      (await patch(owner, set, { version: 1, permissions: ['hosts.view', 'operators.view'] }))
        .status,
    ).toBe(200);
    expect((await call('GET', '/permission-sets', { as: holder })).status).toBe(200);
    expect((await patch(owner, set, { version: 2, permissions: ['hosts.view'] })).status).toBe(200);
    problem(await call('GET', '/permission-sets', { as: holder }), 403, 'forbidden');
  });

  it('removing mobile.use from a set ends the mobile sessions of those who lose it, and only those (ADR 0017)', async () => {
    const set = await mkSet('mobile', ['mobile.use', 'hosts.view']);
    const loses = await mkOperator(name('loses'));
    await assign(loses, set);
    const keeps = await mkOperator(name('keeps'));
    await assign(keeps, set);
    await assign(keeps, await mkSet('mobile-other', ['mobile.use']));
    const lostMobile = await mkSession(loses, 'manager_mobile');
    const lostWeb = await mkSession(loses, 'manager_web');
    const keptMobile = await mkSession(keeps, 'manager_mobile');

    expect((await patch(owner, set, { version: 1, permissions: ['hosts.view'] })).status).toBe(200);

    const session = async (id: string) =>
      (
        await q(
          'SELECT revoked_at IS NOT NULL AS revoked, revoked_reason AS reason FROM operator_sessions WHERE id = $1',
          [id],
        )
      )[0];
    expect(await session(lostMobile)).toEqual({ revoked: true, reason: 'permission_revoked' });
    expect(await session(lostWeb)).toEqual({ revoked: false, reason: null });
    expect(await session(keptMobile)).toEqual({ revoked: false, reason: null });
  });
});

// ============================================================================ delete

describe('criterion 1: sets can be deleted, a set in use cannot', () => {
  it('deletes an unused set: 204, gone from the database and the list; deleting again is 404', async () => {
    const id = await mkSet('gone', ['hosts.view']);
    const reply = await remove(admin, id, 1);
    expect(reply.status).toBe(204);
    noStore(reply);
    expect(reply.body).toBeUndefined();
    expect(await stored(id)).toBeUndefined();
    expect(
      await q('SELECT 1 FROM permission_set_items WHERE permission_set_id = $1', [id]),
    ).toEqual([]);
    const list = await call('GET', '/permission-sets?limit=200', { as: viewer });
    expect(list.body.items.map((s: { id: string }) => s.id)).not.toContain(id);
    problem(await remove(admin, id, 1), 404, 'not_found');
    expect(await auditFor(id, 'permission_set.deleted')).toHaveLength(1);
  });

  it.each(['all branches', 'one branch', 'a disabled operator'])(
    '409 permission_set_in_use when assigned for %s',
    async (how) => {
      const id = await mkSet('used', ['hosts.view']);
      const holder = await mkOperator(name('holder'));
      await assign(holder, id, how === 'one branch' ? branch1 : null);
      if (how === 'a disabled operator') {
        await q(`UPDATE operators SET status = 'disabled' WHERE id = $1`, [holder]);
      }
      problem(await remove(owner, id, 1), 409, 'permission_set_in_use');
      expect(await stored(id)).toBeDefined();
      expect(await setsOf(holder)).toEqual([id]);
      expect(await auditFor(id)).toEqual([]);
    },
  );

  it('can be deleted once the last assignment is removed through the API', async () => {
    const id = await mkSet('freed', ['hosts.view']);
    const holder = await mkOperator(name('holder'));
    expect((await putAssignments(assigner, holder, await version(holder), [id])).status).toBe(200);
    problem(await remove(admin, id, 1), 409, 'permission_set_in_use');
    expect((await putAssignments(assigner, holder, await version(holder), [])).status).toBe(200);
    expect((await remove(admin, id, 1)).status).toBe(204);
  });

  it('404 for an unknown or malformed id; 400 without a usable version', async () => {
    problem(await remove(admin, randomUUID(), 1), 404, 'not_found');
    problem(await remove(admin, 'not-a-uuid', 1), 404, 'not_found');
    const id = await mkSet('noversion', []);
    problem(
      await call('DELETE', `/permission-sets/${id}`, { as: admin }),
      400,
      'validation_failed',
    );
    for (const v of ['abc', '0', '-1', '1.5']) {
      problem(await remove(admin, id, v), 400, 'validation_failed');
    }
    expect(await stored(id)).toBeDefined();
  });
});

// ============================================================================ Owner set

describe('criterion 2: the Owner set cannot be changed and always has every permission', () => {
  const ownerRow = async () =>
    (
      await q('SELECT name, system_key, version FROM permission_sets WHERE id = $1', [ownerSetId])
    )[0];

  it('409 system_permission_set_locked for every edit, by an owner and by a manager of sets', async () => {
    const before = await ownerRow();
    for (const who of [owner, admin]) {
      for (const change of [
        { name: name('NotOwner') },
        { permissions: [] },
        { permissions: ['hosts.view'] },
        { permissions: ALL_KEYS },
      ]) {
        problem(
          await patch(who, ownerSetId, { version: before?.version, ...change }),
          409,
          'system_permission_set_locked',
        );
      }
    }
    expect(await ownerRow()).toEqual(before);
    expect(
      await q('SELECT 1 FROM permission_set_items WHERE permission_set_id = $1', [ownerSetId]),
    ).toEqual([]);
    expect(await auditFor(ownerSetId)).toEqual([]);
  });

  it('409 system_permission_set_locked for a delete (assigned as it is, the lock is the answer)', async () => {
    const before = await ownerRow();
    for (const who of [owner, admin]) {
      problem(
        await remove(who, ownerSetId, before?.version as number),
        409,
        'system_permission_set_locked',
      );
    }
    expect(await ownerRow()).toEqual(before);
  });

  it('lists systemKey owner with every key of the catalogue but the owner-only ones, and owners can use them', async () => {
    const list = await call('GET', '/permission-sets?limit=200', { as: viewer });
    const set = list.body.items.find((s: { id: string }) => s.id === ownerSetId);
    expect(set.systemKey).toBe('owner');
    expect([...set.permissions].sort()).toEqual(
      ALL_KEYS.filter(
        (key) => !(OWNER_ONLY_PERMISSION_KEYS as readonly string[]).includes(key),
      ).sort(),
    );
    expect((await create(owner, { name: name('ByOwner'), permissions: ALL_KEYS })).status).toBe(
      201,
    );
  });
});

// ============================================================================ escalation

describe('criterion 4: nobody can put into a set what they do not hold in all branches', () => {
  it('create with a permission the caller lacks: 403 cannot_grant_permission, nothing stored', async () => {
    for (const permissions of [
      ['payments.take'],
      ['hosts.view', 'payments.refund'],
      ['operators.manage'],
      ALL_KEYS,
    ]) {
      const setName = name('Escalate');
      problem(await create(admin, { name: setName, permissions }), 403, 'cannot_grant_permission');
      expect(await byName(setName)).toEqual([]);
    }
  });

  it('adding a permission the editor lacks: 403, set and version unchanged, no audit', async () => {
    const id = await mkSet('target', ['hosts.view']);
    problem(
      await patch(admin, id, { version: 1, permissions: ['hosts.view', 'payments.take'] }),
      403,
      'cannot_grant_permission',
    );
    // Together with a rename: nothing of the request is applied.
    const before = await stored(id);
    problem(
      await patch(admin, id, {
        version: 1,
        name: name('Smuggled'),
        permissions: ['payments.take'],
      }),
      403,
      'cannot_grant_permission',
    );
    expect(await stored(id)).toEqual(before);
    expect(await auditFor(id)).toEqual([]);
  });

  it('editing the set the editor holds cannot raise the editor', async () => {
    const self = await mkOperator(name('self'));
    const set = await mkSet('selfset', ['permission_sets.manage', 'operators.view']);
    await assign(self, set);
    for (const extra of ['payments.take', 'operators.manage']) {
      problem(
        await patch(self, set, {
          version: 1,
          permissions: ['permission_sets.manage', 'operators.view', extra],
        }),
        403,
        'cannot_grant_permission',
      );
    }
    expect((await stored(set))?.permissions).toEqual(['operators.view', 'permission_sets.manage']);
  });

  it('a permission held in one branch only does not count, for create or edit', async () => {
    const partial = await mkWith('partial', ['permission_sets.manage', 'operators.view']);
    await assign(partial, await mkSet('branchpay', ['payments.take']), branch1);
    problem(
      await create(partial, { name: name('FromBranch'), permissions: ['payments.take'] }),
      403,
      'cannot_grant_permission',
    );
    const id = await mkSet('frombranch', []);
    problem(
      await patch(partial, id, { version: 1, permissions: ['payments.take'] }),
      403,
      'cannot_grant_permission',
    );
    expect((await stored(id))?.permissions).toEqual([]);
  });

  it('contract: the caller must hold every permission of the RESULTING set, so even a rename of a stronger set is refused', async () => {
    const id = await mkSet('stronger', ['hosts.view', 'payments.take']);
    const before = await stored(id);
    problem(
      await patch(admin, id, { version: 1, name: name('Stolen') }),
      403,
      'cannot_grant_permission',
    );
    problem(
      await patch(admin, id, { version: 1, permissions: ['payments.take'] }),
      403,
      'cannot_grant_permission',
    );
    expect(await stored(id)).toEqual(before);
  });

  it('what the editor does hold can be added, and an owner can add anything', async () => {
    const id = await mkSet('grow', []);
    expect(
      (await patch(admin, id, { version: 1, permissions: ['hosts.view', 'mobile.use'] })).status,
    ).toBe(200);
    expect(
      (await patch(owner, id, { version: 2, permissions: ['payments.take', 'backups.manage'] }))
        .status,
    ).toBe(200);
  });

  it.each(['operators.view', 'permission_sets.manage'])(
    'ADR 0017: adding %s to a set assigned to one branch is refused, and the set is unchanged',
    async (organizationKey) => {
      const set = await mkSet('branchset', ['hosts.view']);
      const holder = await mkOperator(name('bh'));
      await assign(holder, set, branch1);
      const before = await stored(set);

      const reply = await patch(owner, set, {
        version: 1,
        permissions: ['hosts.view', organizationKey],
      });
      problem(reply, 400, 'validation_failed');
      expect((reply.body.errors as { pointer: string }[]).map((e) => e.pointer)).toContain(
        '/permissions',
      );
      expect(await stored(set)).toEqual(before);
      expect(await auditFor(set)).toEqual([]);
      problem(await call('GET', '/permission-sets', { as: holder }), 403, 'forbidden');

      // The refusal is about the organization key: a branch-level one can still be added.
      const allowed = await patch(owner, set, {
        version: 1,
        permissions: ['hosts.view', 'hosts.manage'],
      });
      expect(allowed.status).toBe(200);
    },
  );
});

// ============================================================================ versions and double submits

describe('rule-11 stale versions and concurrent edits', () => {
  it('409 stale_version for an old or future version on PATCH and DELETE; nothing changes', async () => {
    const id = await mkSet('stale', ['hosts.view']);
    expect((await patch(admin, id, { version: 1, name: name('Fresh') })).status).toBe(200);
    const current = await stored(id);
    for (const v of [1, 3, 99]) {
      problem(await patch(admin, id, { version: v, name: name('Late') }), 409, 'stale_version');
      problem(await patch(admin, id, { version: v, permissions: [] }), 409, 'stale_version');
      problem(await remove(admin, id, v), 409, 'stale_version');
    }
    expect(await stored(id)).toEqual(current);
    expect(await auditFor(id, 'permission_set.updated')).toHaveLength(1);
  });

  it('rule-11 two edits of one version at the same moment: one 200, one 409, no merge', async () => {
    for (let round = 0; round < 6; round++) {
      const id = await mkSet('race', []);
      const replies = await Promise.all([
        patch(owner, id, { version: 1, permissions: ['hosts.view'] }),
        patch(owner, id, { version: 1, permissions: ['mobile.use'] }),
      ]);
      expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
      const winner = replies[0]?.status === 200 ? 'hosts.view' : 'mobile.use';
      expect(await stored(id)).toMatchObject({ version: 2, permissions: [winner] });
      expect(await auditFor(id, 'permission_set.updated')).toHaveLength(1);
    }
  });

  it('rule-11 a double-submitted PATCH applies once', async () => {
    const id = await mkSet('dblpatch', []);
    const body = { version: 1, permissions: ['hosts.view'] };
    expect((await patch(admin, id, body)).status).toBe(200);
    problem(await patch(admin, id, body), 409, 'stale_version');
    expect((await stored(id))?.version).toBe(2);
    expect(await auditFor(id, 'permission_set.updated')).toHaveLength(1);
  });

  it('rule-11 a double-submitted DELETE at the same moment deletes once', async () => {
    const id = await mkSet('dbldel', []);
    const replies = await Promise.all([remove(admin, id, 1), remove(admin, id, 1)]);
    expect(replies.map((r) => r.status).sort()).toEqual([204, 404]);
    expect(await auditFor(id, 'permission_set.deleted')).toHaveLength(1);
  });

  it('rule-11 POST needs an Idempotency-Key in the right form', async () => {
    const body = { name: name('NoKey'), permissions: [] };
    problem(await create(admin, body, { key: null }), 400, 'idempotency_key_missing');
    expect((await create(admin, body, { key: 'NOT-A-UUID' })).status).toBe(400);
    expect(await byName(body.name)).toEqual([]);
  });

  it('rule-11 a repeated POST returns the first response and creates once', async () => {
    const key = randomUUID();
    const body = { name: name('Once'), permissions: ['hosts.view'] };
    const first = await create(admin, body, { key });
    const again = await create(admin, body, { key });
    expect([first.status, again.status]).toEqual([201, 201]);
    expectContract('PermissionSet', again.body);
    expect(again.body).toEqual(first.body);
    expect(await byName(body.name)).toHaveLength(1);
    expect(await auditFor(first.body.id, 'permission_set.created')).toHaveLength(1);
  });

  it('rule-11 a double tap (same key, same moment) creates once', async () => {
    for (let round = 0; round < 5; round++) {
      const key = randomUUID();
      const body = { name: name('Tap'), permissions: [] };
      const replies = await Promise.all([
        create(admin, body, { key }),
        create(admin, body, { key }),
      ]);
      expect(replies.map((r) => r.status)).toEqual([201, 201]);
      expect(replies[0]?.body.id).toBe(replies[1]?.body.id);
      expect(await byName(body.name)).toHaveLength(1);
      expect(await auditFor(replies[0]?.body.id, 'permission_set.created')).toHaveLength(1);
    }
  });

  it('rule-11 the same key with another body: 422 idempotency_key_reused', async () => {
    const key = randomUUID();
    expect((await create(admin, { name: name('Key'), permissions: [] }, { key })).status).toBe(201);
    const other = { name: name('Key'), permissions: [] };
    problem(await create(admin, other, { key }), 422, 'idempotency_key_reused');
    expect(await byName(other.name)).toEqual([]);
  });

  it('a stored response is not replayed to a caller who has lost the permission', async () => {
    const caller = await mkWith('replay', ['permission_sets.manage']);
    const key = randomUUID();
    const body = { name: name('Replay'), permissions: [] };
    expect((await create(caller, body, { key })).status).toBe(201);
    await q('DELETE FROM operator_assignments WHERE operator_id = $1', [caller]);
    problem(await create(caller, body, { key }), 403, 'forbidden');
  });
});

// ============================================================================ audit

describe('rule-10 every change is audited with who, when and from which app', () => {
  it('rule-10 create, update and delete each write one row naming the actor, the set and the permissions', async () => {
    const started = Date.now() - 5_000;
    const created = await create(admin, { name: name('Audited'), permissions: ['hosts.view'] });
    const id = created.body.id as string;
    expect((await patch(admin, id, { version: 1, permissions: ['mobile.use'] })).status).toBe(200);
    expect((await remove(admin, id, 2)).status).toBe(204);

    const rows = await auditFor(id);
    expect(rows.map((r) => r.action).sort()).toEqual([
      'permission_set.created',
      'permission_set.deleted',
      'permission_set.updated',
    ]);
    for (const entry of rows) {
      expect(entry).toMatchObject({
        actor_type: 'operator',
        actor_id: admin,
        app: 'manager_web',
        entity_type: 'permission_set',
        entity_id: id,
      });
      expect((entry.occurred_at as Date).getTime()).toBeGreaterThan(started);
    }
    const changes = (action: string) =>
      JSON.stringify(rows.find((r) => r.action === action)?.changes);
    expect(changes('permission_set.created')).toContain('hosts.view');
    // An update says what was taken away and what was added.
    expect(changes('permission_set.updated')).toContain('hosts.view');
    expect(changes('permission_set.updated')).toContain('mobile.use');
  });

  it('rule-10 a rename records the old and the new name', async () => {
    const id = await mkSet('OldName', []);
    const oldName = (await stored(id))?.name as string;
    const newName = name('NewName');
    expect((await patch(admin, id, { version: 1, name: newName })).status).toBe(200);
    const [entry] = await auditFor(id, 'permission_set.updated');
    expect(JSON.stringify(entry?.changes)).toContain(oldName);
    expect(JSON.stringify(entry?.changes)).toContain(newName);
  });

  it('rule-10 the app of the caller is recorded (mobile)', async () => {
    const reply = await create(
      admin,
      { name: name('FromPhone'), permissions: [] },
      { app: 'manager_mobile' },
    );
    expect(reply.status).toBe(201);
    const [entry] = await auditFor(reply.body.id, 'permission_set.created');
    expect(entry?.app).toBe('manager_mobile');
  });

  it('rule-10 a change of every catalogue key is recorded in full, not truncated', async () => {
    const created = await create(owner, { name: name('AllKeys'), permissions: ALL_KEYS });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    expect((await patch(owner, id, { version: 1, permissions: [] })).status).toBe(200);
    for (const action of ['permission_set.created', 'permission_set.updated']) {
      const logged = JSON.stringify((await auditFor(id, action)).map((r) => r.changes));
      expect(
        ALL_KEYS.filter((key) => !logged.includes(key)),
        `${action} is missing keys`,
      ).toEqual([]);
    }
  });

  it('rule-10 if the audit row cannot be written, the change does not happen', async () => {
    const id = await mkSet('closed', ['hosts.view']);
    const before = await stored(id);
    const setName = name('NoAudit');
    await q(`CREATE FUNCTION test_refuse_set_audit() RETURNS trigger LANGUAGE plpgsql AS
             $f$ BEGIN RAISE EXCEPTION 'audit refused by test'; END $f$`);
    await q(`CREATE TRIGGER test_refuse_set_audit BEFORE INSERT ON audit_log FOR EACH ROW
             WHEN (NEW.action LIKE 'permission\\_set.%') EXECUTE FUNCTION test_refuse_set_audit()`);
    try {
      const key = randomUUID();
      expect((await create(admin, { name: setName, permissions: [] }, { key })).status).toBe(500);
      expect((await patch(admin, id, { version: 1, permissions: [] })).status).toBe(500);
      expect((await remove(admin, id, 1)).status).toBe(500);
      expect(await byName(setName)).toEqual([]);
      expect(await stored(id)).toEqual(before);
      expect(await q('SELECT 1 FROM idempotency_keys WHERE key = $1', [key])).toEqual([]);
    } finally {
      await q('DROP TRIGGER test_refuse_set_audit ON audit_log');
      await q('DROP FUNCTION test_refuse_set_audit()');
    }
  });
});

// ============================================================================ the management lock

describe('criterion 5: every write takes the shared management lock first', () => {
  const writes: Record<string, () => Promise<() => Promise<Reply>>> = {
    'POST /permission-sets': () =>
      Promise.resolve(() => create(admin, { name: name('Locked'), permissions: [] })),
    'PATCH /permission-sets/{id}': async () => {
      const id = await mkSet('lockp', []);
      return () => patch(admin, id, { version: 1, name: name('LockedP') });
    },
    'DELETE /permission-sets/{id}': async () => {
      const id = await mkSet('lockd', []);
      return () => remove(admin, id, 1);
    },
  };

  it.each(Object.keys(writes))('%s waits for the lock, and reads do not', async (endpoint) => {
    const send = await (writes[endpoint] as () => Promise<() => Promise<Reply>>)();
    const audits = await setAuditCount();
    const held = await holdLock();
    let pending: Promise<Reply> | undefined;
    try {
      pending = send();
      await waitForWaiters(1);
      expect(await setAuditCount()).toBe(audits);
      expect((await call('GET', '/permission-sets', { as: viewer })).status).toBe(200);
    } finally {
      await held.release();
    }
    expect([200, 201, 204]).toContain((await pending).status);
  });

  it.each(Object.keys(writes))(
    '%s re-checks the caller after the lock: permission removed meanwhile is 403',
    async (endpoint) => {
      const send = await (writes[endpoint] as () => Promise<() => Promise<Reply>>)();
      const rows = await q('SELECT * FROM operator_assignments WHERE operator_id = $1', [admin]);
      const audits = await setAuditCount();
      try {
        const reply = await afterChange(send, async (c) => {
          await c.query('DELETE FROM operator_assignments WHERE operator_id = $1', [admin]);
        });
        problem(reply, 403, 'forbidden');
        expect(await setAuditCount()).toBe(audits);
      } finally {
        for (const r of rows) await assign(admin, r.permission_set_id as string);
      }
    },
  );

  it.each(Object.keys(writes))(
    '%s re-checks the session after the lock: revoked meanwhile is 401',
    async (endpoint) => {
      const send = await (writes[endpoint] as () => Promise<() => Promise<Reply>>)();
      await tokenFor(admin, 'manager_web');
      const sessionId = callerSessions.get(`${admin}:manager_web`) as string;
      const audits = await setAuditCount();
      const reply = await afterChange(send, async (c) => {
        await c.query(
          `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_operator' WHERE id = $1`,
          [sessionId],
        );
      });
      problem(reply, 401, 'unauthenticated');
      expect(await setAuditCount()).toBe(audits);
    },
  );

  it('the grant check reads after the lock: a permission the editor lost meanwhile cannot be added', async () => {
    const editor = await mkWith('late', ['permission_sets.manage']);
    const pay = await mkSet('latepay', ['payments.take']);
    await assign(editor, pay);
    const id = await mkSet('latetarget', []);
    const reply = await afterChange(
      () => patch(editor, id, { version: 1, permissions: ['payments.take'] }),
      async (c) => {
        await c.query(
          'DELETE FROM operator_assignments WHERE operator_id = $1 AND permission_set_id = $2',
          [editor, pay],
        );
      },
    );
    problem(reply, 403, 'cannot_grant_permission');
    expect((await stored(id))?.permissions).toEqual([]);
  });

  it('the version check reads after the lock: a set changed meanwhile is stale', async () => {
    for (const send of [
      (id: string) => patch(admin, id, { version: 1, name: name('TooLate') }),
      (id: string) => remove(admin, id, 1),
    ]) {
      const id = await mkSet('latever', []);
      const reply = await afterChange(
        () => send(id),
        async (c) => {
          await c.query('UPDATE permission_sets SET version = version + 1 WHERE id = $1', [id]);
        },
      );
      problem(reply, 409, 'stale_version');
      expect(await stored(id)).toBeDefined();
    }
  });
});

// ============================================================================ serial orders

describe('criterion 6: racing an assignment or removal against a set edit gives one of the two serial orders', () => {
  const addPay = (set: string) =>
    patch(owner, set, { version: 1, permissions: ['hosts.view', 'payments.take'] });
  const scene = async () => {
    const set = await mkSet('serial', ['hosts.view']);
    const target = await mkOperator(name('serialtgt'));
    return { set, target, v: await version(target) };
  };

  it('assign, then strengthen the set: both succeed', async () => {
    const { set, target, v } = await scene();
    const [put, edit] = await inOrder(
      () => putAssignments(assigner, target, v, [set]),
      () => addPay(set),
    );
    expect([put.status, edit.status]).toEqual([200, 200]);
    expect(await setsOf(target)).toEqual([set]);
  });

  it('strengthen the set, then assign: the assigner may no longer give it', async () => {
    const { set, target, v } = await scene();
    const [edit, put] = await inOrder(
      () => addPay(set),
      () => putAssignments(assigner, target, v, [set]),
    );
    expect(edit.status).toBe(200);
    problem(put, 403, 'cannot_grant_permission');
    expect(await setsOf(target)).toEqual([]);
  });

  it('remove, then strengthen: both succeed and the operator has nothing', async () => {
    const { set, target, v } = await scene();
    await assign(target, set);
    const [put, edit] = await inOrder(
      () => putAssignments(assigner, target, v, []),
      () => addPay(set),
    );
    expect([put.status, edit.status]).toEqual([200, 200]);
    expect(await setsOf(target)).toEqual([]);
  });

  it('strengthen, then remove: the target now outranks the remover, the assignment stays', async () => {
    const { set, target, v } = await scene();
    await assign(target, set);
    const [edit, put] = await inOrder(
      () => addPay(set),
      () => putAssignments(assigner, target, v, []),
    );
    expect(edit.status).toBe(200);
    expect(put.status).toBe(403);
    expect(['target_outranks_caller', 'cannot_grant_permission']).toContain(put.body.code);
    expect(await setsOf(target)).toEqual([set]);
  });

  it('assign, then delete: the delete finds the set in use', async () => {
    const { set, target, v } = await scene();
    const [put, del] = await inOrder(
      () => putAssignments(assigner, target, v, [set]),
      () => remove(owner, set, 1),
    );
    expect(put.status).toBe(200);
    problem(del, 409, 'permission_set_in_use');
    expect(await setsOf(target)).toEqual([set]);
  });

  it('delete, then assign: the assignment names a set that no longer exists', async () => {
    const { set, target, v } = await scene();
    const [del, put] = await inOrder(
      () => remove(owner, set, 1),
      () => putAssignments(assigner, target, v, [set]),
    );
    expect(del.status).toBe(204);
    problem(put, 400, 'validation_failed');
    expect(await setsOf(target)).toEqual([]);
    expect(await stored(set)).toBeUndefined();
  });

  it('remove the last assignment, then delete: the delete succeeds', async () => {
    const { set, target, v } = await scene();
    await assign(target, set);
    const [put, del] = await inOrder(
      () => putAssignments(assigner, target, v, []),
      () => remove(owner, set, 1),
    );
    expect([put.status, del.status]).toEqual([200, 204]);
  });

  it('delete, then remove the last assignment: in use first, then removed', async () => {
    const { set, target, v } = await scene();
    await assign(target, set);
    const [del, put] = await inOrder(
      () => remove(owner, set, 1),
      () => putAssignments(assigner, target, v, []),
    );
    problem(del, 409, 'permission_set_in_use');
    expect(put.status).toBe(200);
    expect(await stored(set)).toBeDefined();
  });

  it('the editor loses a permission, then adds it to a set: refused', async () => {
    const editor = await mkWith('serialed', ['permission_sets.manage', 'hosts.view']);
    const pay = await mkSet('serialpay', ['payments.take']);
    await assign(editor, pay);
    const keep = (await setsOf(editor)).filter((s) => s !== pay);
    const id = await mkSet('serialtarget', []);
    const [put, edit] = await inOrder(
      async () => putAssignments(owner, editor, await version(editor), keep),
      () => patch(editor, id, { version: 1, permissions: ['payments.take'] }),
    );
    expect(put.status).toBe(200);
    expect([401, 403]).toContain(edit.status);
    expect((await stored(id))?.permissions).toEqual([]);
  });

  it('unordered assign against delete never leaves an orphan or a server error', async () => {
    for (let round = 0; round < 12; round++) {
      const { set, target, v } = await scene();
      const [put, del] = await Promise.all([
        putAssignments(assigner, target, v, [set]),
        remove(owner, set, 1),
      ]);
      const exists = (await stored(set)) !== undefined;
      expect(['200/409', '400/204']).toContain(`${put.status}/${del.status}`);
      expect(await setsOf(target)).toEqual(exists ? [set] : []);
    }
  });

  it('unordered assign against strengthening matches one serial order', async () => {
    for (let round = 0; round < 12; round++) {
      const { set, target, v } = await scene();
      const [put, edit] = await Promise.all([
        putAssignments(assigner, target, v, [set]),
        addPay(set),
      ]);
      expect(edit.status).toBe(200);
      expect([200, 403]).toContain(put.status);
      expect(await setsOf(target)).toEqual(put.status === 200 ? [set] : []);
    }
  });
});
