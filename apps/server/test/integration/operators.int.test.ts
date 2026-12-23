/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- HTTP response bodies are JSON of unknown shape; each test checks the fields it needs (and the whole body against the contract schema). */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { PERMISSION_KEYS } from '@club/contracts';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp } from '../../src/bootstrap/run.js';
import { loadConfig } from '../../src/common/config/config.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { Database, DatabaseModule } from '../../src/db/index.js';
import { OperatorsModule } from '../../src/modules/operators/index.js';
import { addressOf, captureLogger, validEnv, type LogCapture } from '../helpers.js';
import { TestAudit, TestAuthModule, TestIdempotency } from '../operators-support.js';
import { Sandbox, rowsOf } from './sandbox.js';

/**
 * P1-17: the operators API against real PostgreSQL, through HTTP. Authentication, audit and the
 * idempotency store are the stand-ins of `operators-support.ts`; the tables, triggers and CHECKs
 * are the real ones.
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
const CANARY = 'Tmp-Canary-91827-zq';
const GOOD = `${CANARY}-one`;

let sandbox: Sandbox;
let app: INestApplication;
let base: string;
let capture: LogCapture;
let asSuper: <T>(work: (c: Client) => Promise<T>) => Promise<T>;
let ownerSetId: string;
let counter = 0;
const name = (prefix: string) => `${prefix}${++counter}`;

beforeAll(async () => {
  sandbox = await Sandbox.create();
  asSuper = (work) => sandbox.as(sandbox.superUrl(), work);
  await sandbox.migrate(defaultMigrationsDir());
  const logged = captureLogger();
  capture = logged.capture;
  const holder: { database?: Database } = {};
  const idempotency = new TestIdempotency(() => holder.database as Database);
  const databaseModule = DatabaseModule.register();
  app = await createApiApp(
    loadConfig({
      ...validEnv,
      DATABASE_URL: sandbox.appUrl(),
      NODE_ENV: 'test',
      LOG_LEVEL: 'debug',
    }),
    logged.logger,
    [
      databaseModule,
      OperatorsModule.register({
        audit: new TestAudit(),
        idempotency,
        imports: [databaseModule],
      }),
      TestAuthModule,
    ],
  );
  await app.listen(0, '127.0.0.1');
  holder.database = app.get(Database);
  base = `http://127.0.0.1:${addressOf(app).port}/api/v1`;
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

async function mkSession(operatorId: string, appName = 'manager_web', expiresInDays = 7) {
  return (
    await q(
      `INSERT INTO operator_sessions (id, operator_id, app, device_label, refresh_token_hash, created_at,
                                      last_used_at, expires_at, absolute_expires_at)
       VALUES (uuidv7(), $1, $2, 'Test phone', $3, now(), now(), now() + make_interval(days => $4),
               now() + interval '30 days') RETURNING id`,
      [operatorId, appName, createHash('sha256').update(randomUUID()).digest('hex'), expiresInDays],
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
  if (options.as !== undefined) headers['x-test-operator'] = options.as;
  if (options.app !== undefined) headers['x-test-app'] = options.app;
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

/** Holds the security lock in a transaction of its own until `release` (a commit). */
async function holdLock(work?: (c: Client) => Promise<void>) {
  const client = await sandbox.superClient();
  await client.query('BEGIN');
  await client.query(`SELECT id FROM permission_sets WHERE system_key = 'owner' FOR NO KEY UPDATE`);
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
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
       AND query LIKE '%FOR NO KEY UPDATE%'`,
    );
    if (waiting.length > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('no request is waiting for the security lock');
}

const problem = (reply: Reply, status: number, code: string) => {
  expect(reply.status).toBe(status);
  expect(reply.body).toMatchObject({ status, code });
};

// ---------------------------------------------------------------------------- shared actors

let owner: string;
let admin: string; // operators.view + manage + mobile.use + hosts.view, all branches
let viewer: string; // operators.view only
let plain: string; // hosts.view only
let branchAdmin: string; // operators.view + manage, but for one branch only
let branch1: string;

beforeAll(async () => {
  owner = await mkOwner('root');
  admin = await mkWith('admin', ['operators.view', 'operators.manage', 'mobile.use', 'hosts.view']);
  viewer = await mkWith('viewer', ['operators.view']);
  plain = await mkWith('plain', ['hosts.view']);
  branch1 = await mkBranch();
  branchAdmin = await mkWith('branchadmin', ['operators.view', 'operators.manage'], branch1);
});

// ---------------------------------------------------------------------------- GET /operators

describe('GET /operators', () => {
  it('lists operators for operators.view, as the contract says, with no secret in sight', async () => {
    const reply = await call('GET', '/operators', { as: viewer });
    expect(reply.status).toBe(200);
    expectContract('OperatorList', reply.body);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(reply.headers.get('pragma')).toBe('no-cache');
    const text = JSON.stringify(reply.body);
    expect(text).not.toMatch(/argon2|password_hash|passwordHash|"hash"|pinHash/i);
  });

  it('is refused without the permission, for a branch-only holder, and without a caller', async () => {
    problem(await call('GET', '/operators', { as: plain }), 403, 'forbidden');
    // operators.* are organization-level: holding them in one branch is not enough.
    problem(await call('GET', '/operators', { as: branchAdmin }), 403, 'forbidden');
    problem(await call('GET', '/operators'), 401, 'unauthenticated');
    problem(await call('GET', `/operators`, { as: randomUUID() }), 401, 'unauthenticated');
  });

  it('refuses a caller who must change their password first', async () => {
    const id = await mkOperator(name('fresh'), { mustChange: true });
    await assign(id, await mkSet('v', ['operators.view']));
    problem(await call('GET', '/operators', { as: id }), 403, 'password_change_required');
  });

  it('shows the assignments of branch-scoped operators, filters by status and prefix, and pages', async () => {
    const tag = name('pg');
    const a = await mkOperator(`${tag}.alpha`);
    const b = await mkOperator(`${tag}.bravo`, { status: 'disabled' });
    await assign(a, await mkSet('pgset', ['hosts.view']), branch1);
    const filtered = await call('GET', `/operators?q=${tag}.`, { as: viewer });
    expect(filtered.body.items.map((o: { id: string }) => o.id)).toEqual([a, b]);
    expect(filtered.body.items[0].assignments[0]).toMatchObject({ branchId: branch1 });
    const disabled = await call('GET', `/operators?q=${tag}&status=disabled`, { as: viewer });
    expect(disabled.body.items.map((o: { id: string }) => o.id)).toEqual([b]);
    const first = await call('GET', `/operators?q=${tag}&limit=1`, { as: viewer });
    expect(first.body.items).toHaveLength(1);
    expect(first.body.page.nextCursor).toBeTypeOf('string');
    const second = await call(
      'GET',
      `/operators?q=${tag}&limit=1&cursor=${first.body.page.nextCursor}`,
      { as: viewer },
    );
    expect(second.body.items[0].id).toBe(b);
    expect(second.body.page.nextCursor).toBeUndefined();
    // % and _ in a search are plain characters.
    expect((await call('GET', '/operators?q=%25', { as: viewer })).body.items).toEqual([]);
  });

  it('answers 400 for a bad cursor, limit, status or unknown parameter', async () => {
    for (const query of ['cursor=zzz', 'limit=0', 'limit=201', 'status=gone', 'x=1']) {
      problem(await call('GET', `/operators?${query}`, { as: viewer }), 400, 'validation_failed');
    }
  });
});

describe('GET /operators/{id}', () => {
  it('returns one operator with assignments; 404 for an unknown or malformed id', async () => {
    const id = await mkWith('one', ['hosts.view'], branch1);
    const reply = await call('GET', `/operators/${id}`, { as: viewer });
    expect(reply.status).toBe(200);
    expectContract('Operator', reply.body);
    expect(reply.body.assignments).toHaveLength(1);
    problem(await call('GET', `/operators/${randomUUID()}`, { as: viewer }), 404, 'not_found');
    problem(await call('GET', '/operators/not-a-uuid', { as: viewer }), 404, 'not_found');
    problem(await call('GET', `/operators/${id}`, { as: plain }), 403, 'forbidden');
    problem(await call('GET', `/operators/${id}`, { as: branchAdmin }), 403, 'forbidden');
    problem(await call('GET', `/operators/${id}`), 401, 'unauthenticated');
  });
});

// ---------------------------------------------------------------------------- POST /operators

describe('POST /operators', () => {
  it('creates an operator without access, with a temporary password that is never returned or kept', async () => {
    const username = name('newbie');
    const key = randomUUID();
    const reply = await call('POST', '/operators', {
      as: admin,
      key,
      body: { username, displayName: 'New Person', temporaryPassword: `${GOOD}-create` },
    });
    expect(reply.status).toBe(201);
    expectContract('Operator', reply.body);
    expect(reply.body).toMatchObject({
      username,
      displayName: 'New Person',
      status: 'active',
      mustChangePassword: true,
      assignments: [],
      version: 1,
    });
    expect(Date.parse(reply.body.mustChangeBy) - Date.now()).toBeGreaterThan(71 * 3_600_000);
    expect(Date.parse(reply.body.mustChangeBy) - Date.now()).toBeLessThan(73 * 3_600_000);
    expect(JSON.stringify(reply.body)).not.toContain(CANARY);

    const stored = await row(reply.body.id);
    expect(stored.password_hash).toMatch(/^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$/);
    expect(stored.password_hash).not.toContain(CANARY);
    expect(stored.must_change_password).toBe(true);

    const [entry] = await auditFor(reply.body.id, 'operator.created');
    expect(entry).toMatchObject({ actor_id: admin, app: 'manager_web', entity_type: 'operator' });
    expect(Object.keys(entry?.changes as object).sort()).toEqual([
      'displayName',
      'mustChangeBy',
      'status',
      'username',
    ]);

    const stores = await q(
      `SELECT scope, request_hash, response_body::text AS body FROM idempotency_keys WHERE key = $1`,
      [key],
    );
    expect(stores).toHaveLength(1);
    expect(JSON.stringify(stores)).not.toContain(CANARY);
    expect(JSON.parse(stores[0]?.body as string)).toEqual({ operatorId: reply.body.id });
    expect(stores[0]?.scope).toBe(`operator:${admin}:POST:/api/v1/operators`);
  });

  it('is refused without the permission, without a caller, and for a branch-only holder', async () => {
    const body = { username: name('nope'), displayName: 'No', temporaryPassword: `${GOOD}-x` };
    problem(await call('POST', '/operators', { as: viewer, body }), 403, 'forbidden');
    problem(await call('POST', '/operators', { as: branchAdmin, body }), 403, 'forbidden');
    problem(await call('POST', '/operators', { body }), 401, 'unauthenticated');
    expect(await q('SELECT 1 FROM operators WHERE username = $1', [body.username])).toEqual([]);
  });

  it('answers 409 username_taken without regard to case, and does not store the key of a failure', async () => {
    const username = name('Dup');
    const body = (u: string) => ({
      username: u,
      displayName: 'D',
      temporaryPassword: `${GOOD}-dup`,
    });
    expect((await call('POST', '/operators', { as: admin, body: body(username) })).status).toBe(
      201,
    );
    const key = randomUUID();
    problem(
      await call('POST', '/operators', { as: admin, key, body: body(username.toUpperCase()) }),
      409,
      'username_taken',
    );
    expect(await q('SELECT 1 FROM idempotency_keys WHERE key = $1', [key])).toEqual([]);
  });

  it('only one of two parallel creations of the same name succeeds', async () => {
    const username = name('race');
    const body = { username, displayName: 'R', temporaryPassword: `${GOOD}-race` };
    const replies = await Promise.all([
      call('POST', '/operators', { as: admin, body }),
      call('POST', '/operators', {
        as: admin,
        body: { ...body, username: username.toUpperCase() },
      }),
      call('POST', '/operators', { as: owner, body }),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(await q('SELECT 1 FROM operators WHERE lower(username) = $1', [username])).toHaveLength(
      1,
    );
  });

  it('requires the Idempotency-Key and replays the first result for the same request', async () => {
    const body = { username: name('idem'), displayName: 'I', temporaryPassword: `${GOOD}-idem` };
    problem(
      await call('POST', '/operators', { as: admin, body, key: null }),
      400,
      'idempotency_key_missing',
    );
    problem(
      await call('POST', '/operators', { as: admin, body, key: 'NOT-A-UUID' }),
      400,
      'bad_request',
    );
    const key = randomUUID();
    const first = await call('POST', '/operators', { as: admin, body, key });
    const again = await call('POST', '/operators', { as: admin, body, key });
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(first.body.id);
    expect(await q('SELECT 1 FROM operators WHERE username = $1', [body.username])).toHaveLength(1);
    // The same key with another body is refused and creates nothing.
    const other = { ...body, username: name('idem'), temporaryPassword: `${GOOD}-other` };
    problem(
      await call('POST', '/operators', { as: admin, body: other, key }),
      422,
      'idempotency_key_reused',
    );
    expect(await q('SELECT 1 FROM operators WHERE username = $1', [other.username])).toEqual([]);
    // Another caller with the same key is a separate request.
    const third = await call('POST', '/operators', {
      as: owner,
      body: { ...body, username: name('idem') },
      key,
    });
    expect(third.status).toBe(201);
  });

  it('refuses a weak password with the contract code and creates nothing', async () => {
    const username = name('weak');
    const cases: [string, string][] = [
      ['short', 'too_small'],
      ['x'.repeat(129), 'too_big'],
      ['password123', 'password_too_weak'],
    ];
    for (const [password, code] of cases) {
      const reply = await call('POST', '/operators', {
        as: admin,
        body: { username, displayName: 'W', temporaryPassword: password },
      });
      problem(reply, 400, 'validation_failed');
      expect(reply.body.errors).toEqual([{ pointer: '/temporaryPassword', code }]);
    }
    const same = name('longusername-');
    const equal = await call('POST', '/operators', {
      as: admin,
      body: { username: same, displayName: 'W', temporaryPassword: same },
    });
    expect(equal.body.errors).toEqual([
      { pointer: '/temporaryPassword', code: 'password_too_weak' },
    ]);
    expect(await q('SELECT 1 FROM operators WHERE username = $1', [username])).toEqual([]);
  });

  it('validates the body: unknown fields, usernames, display names', async () => {
    const good = { username: name('val'), displayName: 'V', temporaryPassword: `${GOOD}-val` };
    const bad: Record<string, unknown>[] = [
      { ...good, extra: 1 },
      { ...good, username: 'ab' },
      { ...good, username: 'has space' },
      { ...good, displayName: '' },
      { ...good, displayName: 'bad\u0007name' },
      { ...good, displayName: 'rtl\u202eoverride' },
      { ...good, displayName: '   ' },
      { username: good.username },
    ];
    for (const body of bad) {
      problem(await call('POST', '/operators', { as: admin, body }), 400, 'validation_failed');
    }
    // The password never appears in an error.
    const reply = await call('POST', '/operators', {
      as: admin,
      body: { ...good, temporaryPassword: `${CANARY}-short`.slice(0, 8), extra: 1 },
    });
    expect(JSON.stringify(reply.body)).not.toContain('Tmp-Can');
  });
});

// ---------------------------------------------------------------------------- PATCH

describe('PATCH /operators/{id}', () => {
  it('renames, bumps the version and audits old and new', async () => {
    const id = await mkWith('ren', ['hosts.view']);
    const v = await version(id);
    const reply = await call('PATCH', `/operators/${id}`, {
      as: admin,
      body: { version: v, displayName: 'Renamed Person' },
    });
    expect(reply.status).toBe(200);
    expectContract('Operator', reply.body);
    expect(reply.body).toMatchObject({ displayName: 'Renamed Person', version: v + 1 });
    const [entry] = await auditFor(id, 'operator.updated');
    expect(entry?.actor_id).toBe(admin);
    expect(entry?.changes).toMatchObject({ displayName: { new: 'Renamed Person' } });
  });

  it('gets 409 stale_version for an old version and changes nothing', async () => {
    const id = await mkWith('stale', ['hosts.view']);
    const v = await version(id);
    problem(
      await call('PATCH', `/operators/${id}`, {
        as: admin,
        body: { version: v + 5, displayName: 'X' },
      }),
      409,
      'stale_version',
    );
    expect((await row(id)).display_name).not.toBe('X');
    // Two edits with the same version: one wins, the other is stale.
    const replies = await Promise.all(
      ['One', 'Two'].map((displayName) =>
        call('PATCH', `/operators/${id}`, { as: admin, body: { version: v, displayName } }),
      ),
    );
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await version(id)).toBe(v + 1);
  });

  it('is refused without the permission, for a branch-only holder, and for an unknown id', async () => {
    const id = await mkWith('p', ['hosts.view']);
    const body = { version: 1, displayName: 'Z' };
    problem(await call('PATCH', `/operators/${id}`, { as: viewer, body }), 403, 'forbidden');
    problem(await call('PATCH', `/operators/${id}`, { as: branchAdmin, body }), 403, 'forbidden');
    problem(await call('PATCH', `/operators/${id}`, { body }), 401, 'unauthenticated');
    problem(
      await call('PATCH', `/operators/${randomUUID()}`, { as: admin, body }),
      404,
      'not_found',
    );
  });

  it('follows the target rule: not an owner, not someone who holds more; yourself is fine', async () => {
    const richer = await mkWith('rich', ['hosts.view', 'payments.take']);
    const body = (v: number) => ({ version: v, displayName: 'Spoof' });
    problem(
      await call('PATCH', `/operators/${owner}`, { as: admin, body: body(await version(owner)) }),
      403,
      'owner_required',
    );
    problem(
      await call('PATCH', `/operators/${richer}`, { as: admin, body: body(await version(richer)) }),
      403,
      'target_outranks_caller',
    );
    expect((await row(richer)).display_name).not.toBe('Spoof');
    const mine = await call('PATCH', `/operators/${admin}`, {
      as: admin,
      body: { version: await version(admin), displayName: 'Admin Renamed Self' },
    });
    expect(mine.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------- reset-password

describe('POST /operators/{id}/reset-password', () => {
  it('sets a temporary password, ends every session, raises auth_version and audits without the secret', async () => {
    const id = await mkWith('reset', ['hosts.view']);
    await mkSession(id);
    await mkSession(id, 'manager_mobile');
    const before = await row(id);
    const key = randomUUID();
    const reply = await call('POST', `/operators/${id}/reset-password`, {
      as: admin,
      key,
      body: { version: before.version, temporaryPassword: `${GOOD}-reset` },
    });
    expect(reply.status).toBe(200);
    expectContract('Operator', reply.body);
    expect(reply.body.mustChangePassword).toBe(true);
    expect(reply.body.version).toBe((before.version as number) + 1);
    expect(JSON.stringify(reply.body)).not.toContain(CANARY);
    const after = await row(id);
    expect(after.password_hash).not.toBe(before.password_hash);
    expect(after.password_hash).toMatch(/^\$argon2id\$/);
    expect(after.auth_version).toBe((before.auth_version as number) + 1);
    expect(await liveSessions(id)).toBe(0);
    const reasons = await q(
      'SELECT DISTINCT revoked_reason FROM operator_sessions WHERE operator_id = $1',
      [id],
    );
    expect(reasons).toEqual([{ revoked_reason: 'password_reset' }]);
    const [entry] = await auditFor(id, 'operator.password_reset');
    expect(entry?.changes).toMatchObject({
      credentialChanged: { new: true },
      sessionsRevokedCount: { new: 2 },
    });
    expect(JSON.stringify(entry)).not.toContain(CANARY);
    const stores = await q('SELECT * FROM idempotency_keys WHERE key = $1', [key]);
    expect(JSON.stringify(stores)).not.toContain(CANARY);
  });

  it('is refused for yourself, for an owner by a non-owner, and for someone who holds more', async () => {
    const richer = await mkWith('rich2', ['hosts.view', 'payments.take']);
    const reset = (target: string, as: string, v: number) =>
      call('POST', `/operators/${target}/reset-password`, {
        as,
        body: { version: v, temporaryPassword: `${GOOD}-no` },
      });
    problem(await reset(admin, admin, await version(admin)), 403, 'cannot_modify_self');
    problem(await reset(owner, admin, await version(owner)), 403, 'owner_required');
    problem(await reset(richer, admin, await version(richer)), 403, 'target_outranks_caller');
    problem(await reset(richer, viewer, await version(richer)), 403, 'forbidden');
    problem(await reset(richer, branchAdmin, await version(richer)), 403, 'forbidden');
    expect(await auditFor(richer, 'operator.password_reset')).toEqual([]);
  });

  it('lets an owner reset an owner, and a disabled operator stays disabled', async () => {
    const other = await mkOwner('other');
    const ok = await call('POST', `/operators/${other}/reset-password`, {
      as: owner,
      body: { version: await version(other), temporaryPassword: `${GOOD}-own` },
    });
    expect(ok.status).toBe(200);
    const off = await mkOperator(name('off'), { status: 'disabled' });
    const reply = await call('POST', `/operators/${off}/reset-password`, {
      as: admin,
      body: { version: await version(off), temporaryPassword: `${GOOD}-off` },
    });
    expect(reply.status).toBe(200);
    expect(reply.body.status).toBe('disabled');
  });

  it('answers 409 stale_version, 400 for a weak password, 404, and replays with the same key', async () => {
    const id = await mkWith('resetlongname', ['hosts.view']);
    const v = await version(id);
    problem(
      await call('POST', `/operators/${id}/reset-password`, {
        as: admin,
        body: { version: v + 1, temporaryPassword: `${GOOD}-s` },
      }),
      409,
      'stale_version',
    );
    const weak = await call('POST', `/operators/${id}/reset-password`, {
      as: admin,
      body: { version: v, temporaryPassword: 'short' },
    });
    expect(weak.body.errors).toEqual([{ pointer: '/temporaryPassword', code: 'too_small' }]);
    const username = (await row(id)).username as string;
    expect(username.length).toBeGreaterThanOrEqual(10);
    const eq = await call('POST', `/operators/${id}/reset-password`, {
      as: admin,
      body: { version: v, temporaryPassword: username },
    });
    expect(eq.body.errors).toEqual([{ pointer: '/temporaryPassword', code: 'password_too_weak' }]);
    problem(
      await call('POST', `/operators/${randomUUID()}/reset-password`, {
        as: admin,
        body: { version: 1, temporaryPassword: `${GOOD}-n` },
      }),
      404,
      'not_found',
    );
    const key = randomUUID();
    const body = { version: v, temporaryPassword: `${GOOD}-rep` };
    const first = await call('POST', `/operators/${id}/reset-password`, { as: admin, key, body });
    const again = await call('POST', `/operators/${id}/reset-password`, { as: admin, key, body });
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(await auditFor(id, 'operator.password_reset')).toHaveLength(1);
    expect(await version(id)).toBe(v + 1);
    problem(
      await call('POST', `/operators/${id}/reset-password`, {
        as: admin,
        key,
        body: { version: v, temporaryPassword: `${GOOD}-different` },
      }),
      422,
      'idempotency_key_reused',
    );
  });
});

// ---------------------------------------------------------------------------- disable / enable

describe('POST /operators/{id}/disable and /enable', () => {
  it('disables, ends every session at once, expires the password and audits with the reason', async () => {
    const id = await mkWith('dis', ['hosts.view']);
    await mkSession(id);
    await mkSession(id, 'manager_mobile');
    const v = await version(id);
    const before = await row(id);
    const reply = await call('POST', `/operators/${id}/disable`, {
      as: admin,
      body: { version: v, reason: 'left the club' },
    });
    expect(reply.status).toBe(200);
    expectContract('Operator', reply.body);
    expect(reply.body).toMatchObject({
      status: 'disabled',
      mustChangePassword: true,
      version: v + 1,
    });
    expect(await liveSessions(id)).toBe(0);
    const reasons = await q(
      'SELECT DISTINCT revoked_reason FROM operator_sessions WHERE operator_id = $1',
      [id],
    );
    expect(reasons).toEqual([{ revoked_reason: 'disabled' }]);
    expect((await row(id)).auth_version).toBe((before.auth_version as number) + 1);
    expect(new Date((await row(id)).must_change_by as Date).getTime()).toBeLessThanOrEqual(
      Date.now(),
    );
    const [entry] = await auditFor(id, 'operator.disabled');
    expect(entry).toMatchObject({ reason: 'left the club', actor_id: admin });
    expect(entry?.changes).toMatchObject({
      status: { old: 'active', new: 'disabled' },
      sessionsRevokedCount: { new: 2 },
    });
  });

  it('refuses a session for a disabled operator at the database', async () => {
    const id = await mkWith('dis2', ['hosts.view']);
    await call('POST', `/operators/${id}/disable`, {
      as: admin,
      body: { version: await version(id), reason: 'test' },
    });
    await expect(mkSession(id)).rejects.toMatchObject({ code: 'CG004' });
  });

  it('needs a reason, a current version, and an active target', async () => {
    const id = await mkWith('dis3', ['hosts.view']);
    const v = await version(id);
    problem(
      await call('POST', `/operators/${id}/disable`, { as: admin, body: { version: v } }),
      400,
      'validation_failed',
    );
    problem(
      await call('POST', `/operators/${id}/disable`, {
        as: admin,
        body: { version: v, reason: '' },
      }),
      400,
      'validation_failed',
    );
    problem(
      await call('POST', `/operators/${id}/disable`, {
        as: admin,
        body: { version: v + 1, reason: 'r' },
      }),
      409,
      'stale_version',
    );
    expect((await row(id)).status).toBe('active');
    const ok = await call('POST', `/operators/${id}/disable`, {
      as: admin,
      body: { version: v, reason: 'r' },
    });
    expect(ok.status).toBe(200);
    problem(
      await call('POST', `/operators/${id}/disable`, {
        as: admin,
        body: { version: v + 1, reason: 'r' },
      }),
      409,
      'operator_already_disabled',
    );
  });

  it('is refused for yourself, for an owner by a non-owner, for someone who holds more, and without permission', async () => {
    const richer = await mkWith('rich3', ['hosts.view', 'payments.take']);
    const body = (v: number) => ({ version: v, reason: 'no' });
    problem(
      await call('POST', `/operators/${admin}/disable`, {
        as: admin,
        body: body(await version(admin)),
      }),
      403,
      'cannot_modify_self',
    );
    problem(
      await call('POST', `/operators/${owner}/disable`, {
        as: admin,
        body: body(await version(owner)),
      }),
      403,
      'owner_required',
    );
    problem(
      await call('POST', `/operators/${richer}/disable`, {
        as: admin,
        body: body(await version(richer)),
      }),
      403,
      'target_outranks_caller',
    );
    problem(
      await call('POST', `/operators/${richer}/disable`, { as: viewer, body: body(1) }),
      403,
      'forbidden',
    );
    problem(
      await call('POST', `/operators/${richer}/disable`, { as: branchAdmin, body: body(1) }),
      403,
      'forbidden',
    );
    problem(
      await call('POST', `/operators/${richer}/disable`, { body: body(1) }),
      401,
      'unauthenticated',
    );
    problem(
      await call('POST', `/operators/${randomUUID()}/disable`, { as: admin, body: body(1) }),
      404,
      'not_found',
    );
    expect((await row(richer)).status).toBe('active');
  });

  it('enables: active again, must change the password, and no usable password until a reset', async () => {
    const id = await mkWith('en', ['hosts.view']);
    await call('POST', `/operators/${id}/disable`, {
      as: admin,
      body: { version: await version(id), reason: 'x' },
    });
    const v = await version(id);
    problem(
      await call('POST', `/operators/${id}/enable`, {
        as: admin,
        body: { version: v + 1, reason: 'back' },
      }),
      409,
      'stale_version',
    );
    const reply = await call('POST', `/operators/${id}/enable`, {
      as: admin,
      body: { version: v, reason: 'back' },
    });
    expect(reply.status).toBe(200);
    expectContract('Operator', reply.body);
    expect(reply.body).toMatchObject({ status: 'active', mustChangePassword: true });
    expect(Date.parse(reply.body.mustChangeBy)).toBeLessThanOrEqual(Date.now());
    const [entry] = await auditFor(id, 'operator.enabled');
    expect(entry).toMatchObject({ reason: 'back' });
    problem(
      await call('POST', `/operators/${id}/enable`, {
        as: admin,
        body: { version: v + 1, reason: 'again' },
      }),
      409,
      'operator_not_disabled',
    );
    problem(
      await call('POST', `/operators/${id}/enable`, {
        as: viewer,
        body: { version: v + 1, reason: 'a' },
      }),
      403,
      'forbidden',
    );
  });

  it('a reset between disable and enable gives a live temporary password', async () => {
    const id = await mkWith('en2', ['hosts.view']);
    await call('POST', `/operators/${id}/disable`, {
      as: admin,
      body: { version: await version(id), reason: 'x' },
    });
    await call('POST', `/operators/${id}/reset-password`, {
      as: admin,
      body: { version: await version(id), temporaryPassword: `${GOOD}-en2` },
    });
    const reply = await call('POST', `/operators/${id}/enable`, {
      as: admin,
      body: { version: await version(id), reason: 'back' },
    });
    expect(Date.parse(reply.body.mustChangeBy)).toBeGreaterThan(Date.now() + 60 * 3_600_000);
  });

  it('replays a disable with the same key without a second audit row', async () => {
    const id = await mkWith('dis4', ['hosts.view']);
    const key = randomUUID();
    const body = { version: await version(id), reason: 'dup' };
    const a = await call('POST', `/operators/${id}/disable`, { as: admin, key, body });
    const b = await call('POST', `/operators/${id}/disable`, { as: admin, key, body });
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(b.body.status).toBe('disabled');
    expect(await auditFor(id, 'operator.disabled')).toHaveLength(1);
    problem(
      await call('POST', `/operators/${id}/disable`, { as: admin, body, key: null }),
      400,
      'idempotency_key_missing',
    );
  });
});

// ---------------------------------------------------------------------------- sessions

describe('GET and DELETE /operators/{id}/sessions', () => {
  it('lists live sessions only, never a hash, and pages', async () => {
    const id = await mkWith('ses', ['hosts.view']);
    const s1 = await mkSession(id);
    const s2 = await mkSession(id, 'manager_mobile');
    const dead = await mkSession(id);
    await q(
      `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'signed_out' WHERE id = $1`,
      [dead],
    );
    const reply = await call('GET', `/operators/${id}/sessions`, { as: admin });
    expect(reply.status).toBe(200);
    expectContract('OperatorSessionList', reply.body);
    expect(reply.body.items.map((s: { id: string }) => s.id).sort()).toEqual([s1, s2].sort());
    expect(JSON.stringify(reply.body)).not.toMatch(/hash|token/i);
    const first = await call('GET', `/operators/${id}/sessions?limit=1`, { as: admin });
    expect(first.body.items).toHaveLength(1);
    const second = await call(
      'GET',
      `/operators/${id}/sessions?limit=1&cursor=${first.body.page.nextCursor}`,
      { as: admin },
    );
    expect(second.body.items).toHaveLength(1);
    expect(second.body.items[0].id).not.toBe(first.body.items[0].id);
    expect(second.body.page.nextCursor).toBeUndefined();
  });

  it('is refused without operators.manage (view is not enough), 404 for an unknown operator', async () => {
    const id = await mkWith('ses2', ['hosts.view']);
    problem(await call('GET', `/operators/${id}/sessions`, { as: viewer }), 403, 'forbidden');
    problem(await call('GET', `/operators/${id}/sessions`, { as: branchAdmin }), 403, 'forbidden');
    problem(await call('GET', `/operators/${id}/sessions`), 401, 'unauthenticated');
    problem(
      await call('GET', `/operators/${randomUUID()}/sessions`, { as: admin }),
      404,
      'not_found',
    );
  });

  it('DELETE signs the operator out everywhere and touches nobody else', async () => {
    const id = await mkWith('ses3', ['hosts.view']);
    const bystander = await mkWith('ses4', ['hosts.view']);
    await mkSession(id);
    await mkSession(id, 'manager_mobile');
    await mkSession(bystander);
    const reply = await call('DELETE', `/operators/${id}/sessions`, { as: admin });
    expect(reply.status).toBe(204);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(await liveSessions(id)).toBe(0);
    expect(await liveSessions(bystander)).toBe(1);
    const reasons = await q(
      'SELECT DISTINCT revoked_reason FROM operator_sessions WHERE operator_id = $1',
      [id],
    );
    expect(reasons).toEqual([{ revoked_reason: 'revoked_by_operator' }]);
    const [entry] = await auditFor(id, 'operator_session.revoked_all');
    expect(entry?.changes).toMatchObject({ sessionsRevokedCount: { new: 2 } });
    expect((await row(id)).status).toBe('active');
  });

  it('DELETE follows the target rule and the permission check', async () => {
    const richer = await mkWith('ses5', ['hosts.view', 'payments.take']);
    await mkSession(richer);
    problem(
      await call('DELETE', `/operators/${richer}/sessions`, { as: admin }),
      403,
      'target_outranks_caller',
    );
    problem(
      await call('DELETE', `/operators/${owner}/sessions`, { as: admin }),
      403,
      'owner_required',
    );
    problem(
      await call('DELETE', `/operators/${richer}/sessions`, { as: viewer }),
      403,
      'forbidden',
    );
    problem(await call('DELETE', `/operators/${richer}/sessions`), 401, 'unauthenticated');
    problem(
      await call('DELETE', `/operators/${randomUUID()}/sessions`, { as: admin }),
      404,
      'not_found',
    );
    expect(await liveSessions(richer)).toBe(1);
  });
});

// ---------------------------------------------------------------------------- assignments

describe('PUT /operators/{id}/assignments', () => {
  const put = (target: string, as: string, v: number, assignments: unknown[]) =>
    call('PUT', `/operators/${target}/assignments`, { as, body: { version: v, assignments } });

  it('replaces assignments, keeps unchanged ones, bumps version and auth_version, and audits', async () => {
    const target = await mkOperator(name('tgt'));
    const setA = await mkSet('A', ['hosts.view']);
    const setB = await mkSet('B', ['mobile.use']);
    const v0 = await version(target);
    const first = await put(target, admin, v0, [
      { permissionSetId: setA },
      { permissionSetId: setB, branchId: branch1 },
    ]);
    expect(first.status).toBe(200);
    expectContract('Operator', first.body);
    expect(first.body.assignments).toHaveLength(2);
    expect(first.body.version).toBe(v0 + 1);
    const keptId = first.body.assignments.find(
      (a: { permissionSetId: string }) => a.permissionSetId === setA,
    ).id;
    const auth1 = (await row(target)).auth_version as number;
    const second = await put(target, admin, v0 + 1, [{ permissionSetId: setA }]);
    expect(second.body.assignments).toEqual([{ id: keptId, permissionSetId: setA }]);
    expect((await row(target)).auth_version).toBe(auth1 + 1);
    const [added, replaced] = await auditFor(target, 'operator.assignments_replaced');
    expect(added?.changes).toMatchObject({ addedCount: { new: 2 }, removedCount: { new: 0 } });
    expect(replaced?.changes).toMatchObject({ addedCount: { new: 0 }, removedCount: { new: 1 } });
    // Sending the same list again changes nothing: no new version, no audit row.
    const same = await put(target, admin, v0 + 2, [{ permissionSetId: setA }]);
    expect(same.body.version).toBe(v0 + 2);
    expect(await auditFor(target, 'operator.assignments_replaced')).toHaveLength(2);
  });

  it('refuses to grant what the caller does not hold, and says so with cannot_grant_permission', async () => {
    const target = await mkOperator(name('tgt'));
    const strong = await mkSet('strong', ['hosts.view', 'payments.take']);
    const wrongBranch = await mkSet('wb', ['hosts.view']);
    problem(
      await put(target, admin, await version(target), [{ permissionSetId: strong }]),
      403,
      'cannot_grant_permission',
    );
    // The Owner set can be given only by an owner.
    problem(
      await put(target, admin, await version(target), [{ permissionSetId: ownerSetId }]),
      403,
      'cannot_grant_permission',
    );
    expect(await q('SELECT 1 FROM operator_assignments WHERE operator_id = $1', [target])).toEqual(
      [],
    );
    // A branch holder cannot manage operators at all, so cannot_grant is reached only by callers
    // with organization-wide operators.manage whose other permissions are partial:
    const partial = await mkOperator(name('partial'));
    await assign(partial, await mkSet('pm', ['operators.view', 'operators.manage']));
    await assign(partial, wrongBranch, branch1);
    problem(
      await put(target, partial, await version(target), [{ permissionSetId: wrongBranch }]),
      403,
      'cannot_grant_permission',
    );
    // The same set for the one branch where the caller holds it is fine.
    const inBranch = await put(target, partial, await version(target), [
      { permissionSetId: wrongBranch, branchId: branch1 },
    ]);
    expect(inBranch.status).toBe(200);
  });

  it('lets an owner give the Owner set (all branches only) and an owner demote another owner', async () => {
    const target = await mkOperator(name('promo'));
    const o2 = await mkOwner('o2');
    // Owner assignments exist now: owner and o2 are two active owners.
    const promoted = await put(target, owner, await version(target), [
      { permissionSetId: ownerSetId },
    ]);
    expect(promoted.status).toBe(200);
    const demoted = await put(target, owner, await version(target), []);
    expect(demoted.status).toBe(200);
    expect(demoted.body.assignments).toEqual([]);
    const demoteO2 = await put(o2, owner, await version(o2), []);
    expect(demoteO2.status).toBe(200);
  });

  it('refuses yourself, a stronger target, an owner by a non-owner, and a caller without the permission', async () => {
    const richer = await mkWith('rich4', ['hosts.view', 'payments.take']);
    const setA = await mkSet('A2', ['hosts.view']);
    problem(
      await put(admin, admin, await version(admin), [{ permissionSetId: setA }]),
      403,
      'cannot_modify_self',
    );
    problem(await put(owner, owner, await version(owner), []), 403, 'cannot_modify_self');
    problem(await put(richer, admin, await version(richer), []), 403, 'target_outranks_caller');
    problem(await put(owner, admin, await version(owner), []), 403, 'owner_required');
    problem(await put(richer, viewer, await version(richer), []), 403, 'forbidden');
    problem(await put(richer, branchAdmin, await version(richer), []), 403, 'forbidden');
    problem(
      await call('PUT', `/operators/${richer}/assignments`, {
        body: { version: 1, assignments: [] },
      }),
      401,
      'unauthenticated',
    );
    problem(await put(randomUUID(), admin, 1, []), 404, 'not_found');
    expect(
      await q('SELECT 1 FROM operator_assignments WHERE operator_id = $1', [richer]),
    ).toHaveLength(1);
  });

  it('validates ids and combinations with 400 validation_failed and invalid_value pointers', async () => {
    const target = await mkOperator(name('val'));
    const setA = await mkSet('A3', ['hosts.view']);
    const orgSet = await mkSet('org', ['operators.view']);
    const archived = await mkBranch('archived');
    const v = await version(target);
    const cases: [unknown[], string][] = [
      [[{ permissionSetId: randomUUID() }], '/assignments/0/permissionSetId'],
      [[{ permissionSetId: setA, branchId: randomUUID() }], '/assignments/0/branchId'],
      [[{ permissionSetId: setA, branchId: archived }], '/assignments/0/branchId'],
      [[{ permissionSetId: ownerSetId, branchId: branch1 }], '/assignments/0/branchId'],
      [[{ permissionSetId: orgSet, branchId: branch1 }], '/assignments/0/branchId'],
      [[{ permissionSetId: setA }, { permissionSetId: setA }], '/assignments/1'],
    ];
    for (const [assignments, pointer] of cases) {
      const reply = await put(target, owner, v, assignments);
      problem(reply, 400, 'validation_failed');
      expect(reply.body.errors).toContainEqual({ pointer, code: 'invalid_value' });
    }
    expect(await q('SELECT 1 FROM operator_assignments WHERE operator_id = $1', [target])).toEqual(
      [],
    );
    // Shape errors never reach the service.
    for (const body of [
      { version: v },
      { version: v, assignments: [{ branchId: branch1 }] },
      { version: v, assignments: [], x: 1 },
    ]) {
      problem(
        await call('PUT', `/operators/${target}/assignments`, { as: admin, body }),
        400,
        'validation_failed',
      );
    }
  });

  it('gets 409 stale_version for an old version', async () => {
    const target = await mkOperator(name('stale'));
    problem(await put(target, admin, (await version(target)) + 3, []), 409, 'stale_version');
  });

  it('ends mobile sessions when mobile.use goes, keeps the web session, and drops cached permissions', async () => {
    const target = await mkOperator(name('mob'));
    const mobileSet = await mkSet('mobile', ['mobile.use']);
    const hostsSet = await mkSet('hosts', ['hosts.view']);
    const granted = await put(target, admin, await version(target), [
      { permissionSetId: mobileSet },
      { permissionSetId: hostsSet },
    ]);
    expect(granted.status).toBe(200);
    await mkSession(target, 'manager_mobile');
    await mkSession(target, 'manager_web');
    const auth = (await row(target)).auth_version as number;
    const reply = await put(target, admin, await version(target), [{ permissionSetId: hostsSet }]);
    expect(reply.status).toBe(200);
    expect(await liveSessions(target, 'manager_mobile')).toBe(0);
    expect(await liveSessions(target, 'manager_web')).toBe(1);
    expect((await row(target)).auth_version).toBe(auth + 1);
    const [, entry] = await auditFor(target, 'operator.assignments_replaced');
    expect(entry?.changes).toMatchObject({ sessionsRevokedCount: { new: 1 } });
    const reasons = await q(
      `SELECT revoked_reason FROM operator_sessions WHERE operator_id = $1 AND app = 'manager_mobile'`,
      [target],
    );
    expect(reasons).toEqual([{ revoked_reason: 'permission_revoked' }]);
  });

  it('keeps mobile sessions when mobile.use is still held in some branch', async () => {
    const target = await mkOperator(name('mob2'));
    const mobileSet = await mkSet('mobile2', ['mobile.use']);
    await put(target, admin, await version(target), [
      { permissionSetId: mobileSet, branchId: branch1 },
    ]);
    await mkSession(target, 'manager_mobile');
    const hostsSet = await mkSet('hosts2', ['hosts.view']);
    await put(target, admin, await version(target), [
      { permissionSetId: mobileSet, branchId: branch1 },
      { permissionSetId: hostsSet },
    ]);
    expect(await liveSessions(target, 'manager_mobile')).toBe(1);
  });
});

// ---------------------------------------------------------------------------- catalogue

describe('GET /permissions and /permission-sets', () => {
  it('lists the catalogue in pages, for operators.view only', async () => {
    const first = await call('GET', '/permissions', { as: viewer });
    expect(first.status).toBe(200);
    expectContract('PermissionCatalogue', first.body);
    expect(first.body.items).toHaveLength(50);
    const second = await call('GET', `/permissions?cursor=${first.body.page.nextCursor}`, {
      as: viewer,
    });
    expect([...first.body.items, ...second.body.items].map((i: { key: string }) => i.key)).toEqual([
      ...PERMISSION_KEYS,
    ]);
    expect(second.body.page.nextCursor).toBeUndefined();
    problem(await call('GET', '/permissions', { as: plain }), 403, 'forbidden');
    problem(await call('GET', '/permissions', { as: branchAdmin }), 403, 'forbidden');
    problem(await call('GET', '/permissions'), 401, 'unauthenticated');
    problem(await call('GET', '/permissions?cursor=zz', { as: viewer }), 400, 'validation_failed');
  });

  it('lists permission sets, with every key for the Owner set', async () => {
    const reply = await call('GET', '/permission-sets?limit=200', { as: viewer });
    expect(reply.status).toBe(200);
    expectContract('PermissionSetList', reply.body);
    const ownerSet = reply.body.items.find((s: { systemKey?: string }) => s.systemKey === 'owner');
    expect(ownerSet.permissions).toEqual([...PERMISSION_KEYS]);
    problem(await call('GET', '/permission-sets', { as: plain }), 403, 'forbidden');
    problem(await call('GET', '/permission-sets', { as: branchAdmin }), 403, 'forbidden');
    problem(await call('GET', '/permission-sets'), 401, 'unauthenticated');
  });
});

// ---------------------------------------------------------------------------- the last owner

const activeAmong = async (ids: string[]) =>
  Number(
    (
      await q(
        `SELECT count(*)::int AS n FROM operators WHERE id = ANY($1::uuid[]) AND status = 'active'`,
        [ids],
      )
    )[0]?.n,
  );

describe('the last active owner (parallel)', () => {
  it('two owners disabling each other at the same moment leave one', async () => {
    for (let round = 0; round < 8; round++) {
      const a = await mkOwner('ra');
      const b = await mkOwner('rb');
      const va = await version(a);
      const vb = await version(b);
      const replies = await Promise.all([
        call('POST', `/operators/${b}/disable`, { as: a, body: { version: vb, reason: 'race' } }),
        call('POST', `/operators/${a}/disable`, { as: b, body: { version: va, reason: 'race' } }),
      ]);
      const statuses = replies.map((r) => r.status).sort();
      expect(statuses[0]).toBe(200);
      expect([401, 409]).toContain(statuses[1]);
      expect(await activeAmong([a, b])).toBe(1);
    }
  });

  it('five owners disabling each other in a ring leave at least one, and every 200 is a real disable', async () => {
    const ring = [
      await mkOwner('r1'),
      await mkOwner('r2'),
      await mkOwner('r3'),
      await mkOwner('r4'),
      await mkOwner('r5'),
    ];
    const versions = await Promise.all(ring.map(version));
    const replies = await Promise.all(
      ring.map((id, i) => {
        const target = ring[(i + 1) % ring.length] as string;
        return call('POST', `/operators/${target}/disable`, {
          as: id,
          body: { version: versions[(i + 1) % ring.length], reason: 'ring' },
        });
      }),
    );
    expect(await activeAmong(ring)).toBeGreaterThanOrEqual(1);
    const succeeded = replies.filter((r) => r.status === 200).length;
    expect(ring.length - (await activeAmong(ring))).toBe(succeeded);
    for (const r of replies) expect([200, 401, 409]).toContain(r.status);
  });

  it('demoting an owner while that owner disables the demoter leaves one owner', async () => {
    for (let round = 0; round < 6; round++) {
      const a = await mkOwner('da');
      const b = await mkOwner('db');
      const va = await version(a);
      const vb = await version(b);
      const [demote, off] = await Promise.all([
        call('PUT', `/operators/${b}/assignments`, {
          as: a,
          body: { version: vb, assignments: [] },
        }),
        call('POST', `/operators/${a}/disable`, { as: b, body: { version: va, reason: 'race' } }),
      ]);
      expect([demote.status, off.status].filter((s) => s === 200).length).toBeGreaterThanOrEqual(1);
      const owners = await q(
        `SELECT o.id FROM operators o JOIN operator_assignments x ON x.operator_id = o.id
         WHERE o.status = 'active' AND x.branch_id IS NULL AND x.permission_set_id = $1 AND o.id = ANY($2::uuid[])`,
        [ownerSetId, [a, b]],
      );
      expect(owners.length).toBe(1);
    }
  });

  it('the checks read the database after the lock: a caller disabled meanwhile is refused', async () => {
    const a = await mkOwner('la');
    const b = await mkOwner('lb');
    const vb = await version(b);
    const held = await holdLock(async (c) => {
      // Someone else disables the caller while the request waits for the lock.
      await c.query(
        `UPDATE operators SET status = 'disabled', version = version + 1 WHERE id = $1`,
        [a],
      );
    });
    const pending = call('POST', `/operators/${b}/disable`, {
      as: a,
      body: { version: vb, reason: 'late' },
    });
    const early = await Promise.race([
      pending,
      new Promise((r) => setTimeout(() => r('waiting'), 300)),
    ]);
    expect(early).toBe('waiting');
    await waitUntilBlocked();
    await held.release();
    problem(await pending, 401, 'unauthenticated');
    expect((await row(b)).status).toBe('active');
  });

  it('the grant check reads the database after the lock: a permission removed meanwhile is not granted', async () => {
    const setS = await mkSet('S', ['hosts.view', 'payments.take']);
    const x = await mkWith('gx', ['operators.view', 'operators.manage']);
    await assign(x, setS);
    const target = await mkOperator(name('gt'));
    const v = await version(target);
    const held = await holdLock(async (c) => {
      await c.query(
        'DELETE FROM operator_assignments WHERE operator_id = $1 AND permission_set_id = $2',
        [x, setS],
      );
    });
    const pending = call('PUT', `/operators/${target}/assignments`, {
      as: x,
      body: { version: v, assignments: [{ permissionSetId: setS }] },
    });
    await waitUntilBlocked();
    await held.release();
    problem(await pending, 403, 'cannot_grant_permission');
    expect(await q('SELECT 1 FROM operator_assignments WHERE operator_id = $1', [target])).toEqual(
      [],
    );
  });

  it('a reset waits for the lock, then sees the target outrank the caller', async () => {
    const target = await mkWith('lt', ['hosts.view']);
    const caller = await mkWith('lc', ['operators.view', 'operators.manage', 'hosts.view']);
    const v = await version(target);
    const held = await holdLock(async (c) => {
      const extra = await c.query(
        `INSERT INTO permission_sets (id, name) VALUES (uuidv7(), 'late-set') RETURNING id`,
      );
      const setId = (extra.rows[0] as { id: string }).id;
      await c.query(`INSERT INTO permission_set_items VALUES ($1, 'payments.take')`, [setId]);
      await c.query(
        `INSERT INTO operator_assignments (id, operator_id, permission_set_id) VALUES (uuidv7(), $1, $2)`,
        [target, setId],
      );
    });
    const pending = call('POST', `/operators/${target}/reset-password`, {
      as: caller,
      body: { version: v, temporaryPassword: `${GOOD}-late` },
    });
    await waitUntilBlocked();
    await held.release();
    problem(await pending, 403, 'target_outranks_caller');
  });
});

// ---------------------------------------------------------------------------- secrets

describe('no secret leaves the server', () => {
  it('the temporary passwords used above are in no log, audit row, idempotency row or response', async () => {
    expect(capture.text).not.toContain(CANARY);
    const audit = await q('SELECT changes::text AS c, reason FROM audit_log');
    expect(JSON.stringify(audit)).not.toContain(CANARY);
    const keys = await q(
      'SELECT scope, request_hash, response_body::text AS b FROM idempotency_keys',
    );
    expect(JSON.stringify(keys)).not.toContain(CANARY);
    for (const k of keys) expect(k.request_hash).toMatch(/^[0-9a-f]{64}$/);
    const hashes = await q('SELECT password_hash FROM operators');
    expect(JSON.stringify(hashes)).not.toContain(CANARY);
    // Argon2 strings are in the table, not in the audit log or the logs.
    expect(JSON.stringify(audit)).not.toContain('$argon2');
    expect(capture.text).not.toContain('$argon2');
  });
});
