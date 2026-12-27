/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- HTTP response bodies are JSON of unknown shape; each test checks the fields it needs (and the whole body against the contract schema). */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { OWNER_ONLY_PERMISSION_KEYS, PERMISSION_KEYS } from '@club/contracts';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp, runApi } from '../../src/bootstrap/run.js';
import { loadConfig } from '../../src/common/config/config.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { DatabaseModule } from '../../src/db/index.js';
import { AuditModule } from '../../src/modules/audit/index.js';
import {
  AccessTokenPrincipalSource,
  AccessTokenService,
  AuthModule,
  loadAuthConfig,
} from '../../src/modules/auth/index.js';
import { OperatorsModule } from '../../src/modules/operators/index.js';
import { encodeCursor } from '../../src/modules/operators/cursor.js';
import { addressOf, captureLogger, freePort, validEnv, type LogCapture } from '../helpers.js';
import { Sandbox, rowsOf } from './sandbox.js';

/**
 * P1-17: the operators API against real PostgreSQL, through HTTP, as in production: the real
 * access tokens and permission guard (P1-14, P1-16), sessions (P1-15), audit service (P1-11) and
 * idempotency store (P1-12). A caller is named by `as`: the helper gives them a live session and a
 * signed access token of the current `auth_version`.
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
};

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
    // The first response itself is stored, so that a replay can answer with it (P1-37).
    expect(JSON.parse(stores[0]?.body as string)).toEqual(reply.body);
    expect(stores[0]?.scope).toBe(`operator:${admin}:POST:/api/v1/operators`);
  });

  it('stores and replays a username and display name that look like a credential', async () => {
    const odd = `${randomUUID().replaceAll('-', '')}`;
    const body = { username: odd, displayName: odd, temporaryPassword: `${GOOD}-odd` };
    const key = randomUUID();
    const first = await call('POST', '/operators', { as: admin, body, key });
    expect(first.status).toBe(201);
    expect((await call('POST', '/operators', { as: admin, body, key })).body).toEqual(first.body);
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
    expect(again.body).toEqual(first.body);
    expect(await q('SELECT 1 FROM operators WHERE username = $1', [body.username])).toHaveLength(1);
    // A replay is the first response, also after the operator was changed.
    expect(
      (
        await call('PATCH', `/operators/${first.body.id}`, {
          as: admin,
          body: { version: first.body.version, displayName: 'Changed since' },
        })
      ).status,
    ).toBe(200);
    const later = await call('POST', '/operators', { as: admin, body, key });
    expect([later.status, later.body]).toEqual([201, first.body]);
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
    if (ok.status !== 200)
      console.log(
        capture.text
          .split('\n')
          .filter((l) => /error|500/i.test(l))
          .slice(-3)
          .join('\n'),
      );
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

  it('enable is refused without a caller, for a branch-only holder, without permission, and by the target rule', async () => {
    const disabledRicher = await mkOperator(name('er'), { status: 'disabled' });
    await assign(disabledRicher, await mkSet('ersep', ['hosts.view', 'payments.take']));
    const disabledOwner = await mkOwner('eo');
    await q("UPDATE operators SET status = 'disabled' WHERE id = $1", [disabledOwner]);
    const plainDisabled = await mkOperator(name('ep'), { status: 'disabled' });
    const enable = async (target: string, as?: string) =>
      call('POST', `/operators/${target}/enable`, {
        ...(as === undefined ? {} : { as }),
        body: { version: await version(target), reason: 'back' },
      });
    problem(await enable(plainDisabled), 401, 'unauthenticated');
    problem(await enable(plainDisabled, branchAdmin), 403, 'forbidden');
    problem(await enable(plainDisabled, viewer), 403, 'forbidden');
    problem(await enable(disabledOwner, admin), 403, 'owner_required');
    problem(await enable(disabledRicher, admin), 403, 'target_outranks_caller');
    for (const id of [plainDisabled, disabledOwner, disabledRicher]) {
      expect((await row(id)).status).toBe('disabled');
      expect(await auditFor(id, 'operator.enabled')).toEqual([]);
    }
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
    const before = await row(id);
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
    // The sessions wiring binds this action to the entity type operator_session; the id is the operator.
    expect(entry?.changes).toMatchObject({ sessionsRevokedCount: { new: 2 } });
    expect(entry).toMatchObject({
      entity_type: 'operator_session',
      entity_id: id,
      actor_id: admin,
    });
    expect((await row(id)).status).toBe('active');
    // auth_version rises (cached permissions end); the version that editors compare does not move.
    expect((await row(id)).auth_version).toBe((before.auth_version as number) + 1);
    expect((await row(id)).version).toBe(before.version);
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
    problem(
      await call('DELETE', `/operators/${richer}/sessions`, { as: branchAdmin }),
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

  it('lists permission sets, with every key but the owner-only ones for the Owner set', async () => {
    const reply = await call('GET', '/permission-sets?limit=200', { as: viewer });
    expect(reply.status).toBe(200);
    expectContract('PermissionSetList', reply.body);
    const ownerSet = reply.body.items.find((s: { systemKey?: string }) => s.systemKey === 'owner');
    expect(ownerSet.permissions).toEqual(
      PERMISSION_KEYS.filter(
        (key) => !(OWNER_ONLY_PERMISSION_KEYS as readonly string[]).includes(key),
      ),
    );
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

// ---------------------------------------------------------------------------- the management lock

describe('the management lock and the re-check of the caller (every write)', () => {
  /** One valid request per write endpoint, prepared before the lock is held. */
  const writes: Record<string, () => Promise<() => Promise<Reply>>> = {
    'POST /operators': () =>
      Promise.resolve(() =>
        call('POST', '/operators', {
          as: admin,
          body: { username: name('lk'), displayName: 'L', temporaryPassword: `${GOOD}-lk` },
        }),
      ),
    'PATCH /operators/{id}': async () => {
      const t = await mkWith('lkp', ['hosts.view']);
      const v = await version(t);
      return () =>
        call('PATCH', `/operators/${t}`, { as: admin, body: { version: v, displayName: 'New' } });
    },
    'POST /operators/{id}/reset-password': async () => {
      const t = await mkWith('lkr', ['hosts.view']);
      const v = await version(t);
      return () =>
        call('POST', `/operators/${t}/reset-password`, {
          as: admin,
          body: { version: v, temporaryPassword: `${GOOD}-lkr` },
        });
    },
    'POST /operators/{id}/disable': async () => {
      const t = await mkWith('lkd', ['hosts.view']);
      const v = await version(t);
      return () =>
        call('POST', `/operators/${t}/disable`, {
          as: admin,
          body: { version: v, reason: 'lock' },
        });
    },
    'POST /operators/{id}/enable': async () => {
      const t = await mkOperator(name('lke'), { status: 'disabled' });
      const v = await version(t);
      return () =>
        call('POST', `/operators/${t}/enable`, { as: admin, body: { version: v, reason: 'lock' } });
    },
    'DELETE /operators/{id}/sessions': async () => {
      const t = await mkWith('lks', ['hosts.view']);
      await mkSession(t);
      return () => call('DELETE', `/operators/${t}/sessions`, { as: admin });
    },
    'PUT /operators/{id}/assignments': async () => {
      const t = await mkOperator(name('lka'));
      const v = await version(t);
      const set = await mkSet('lkset', ['hosts.view']);
      return () =>
        call('PUT', `/operators/${t}/assignments`, {
          as: admin,
          body: { version: v, assignments: [{ permissionSetId: set }] },
        });
    },
  };

  it.each(Object.keys(writes))(
    '%s waits for the management lock, and a read does not',
    async (endpoint) => {
      const send = await (writes[endpoint] as () => Promise<() => Promise<Reply>>)();
      const held = await holdLock();
      const pending = send();
      const early = await Promise.race([
        pending,
        new Promise((r) => setTimeout(() => r('waiting'), 300)),
      ]);
      expect(early).toBe('waiting');
      await waitUntilBlocked();
      // A read is not blocked by it.
      expect((await call('GET', '/operators?limit=1', { as: viewer })).status).toBe(200);
      await held.release();
      expect([200, 201, 204]).toContain((await pending).status);
    },
  );

  it.each(Object.keys(writes))(
    '%s refuses a caller whose session was revoked while the request waited',
    async (endpoint) => {
      const send = await (writes[endpoint] as () => Promise<() => Promise<Reply>>)();
      await tokenFor(admin, 'manager_web');
      const sessionId = callerSessions.get(`${admin}:manager_web`) as string;
      const held = await holdLock(async (c) => {
        await c.query(
          `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_operator' WHERE id = $1`,
          [sessionId],
        );
      });
      const pending = send();
      await waitUntilBlocked();
      await held.release();
      problem(await pending, 401, 'unauthenticated');
    },
  );

  /** Holds the lock, lets `change` happen meanwhile, and sends `send`: it must see the change. */
  async function afterChange(
    change: (c: Client, caller: string, sessionId: string) => Promise<void>,
    options: { permissions?: string[] } = {},
  ) {
    const caller = await mkWith(
      'rc',
      options.permissions ?? ['operators.view', 'operators.manage'],
    );
    const target = await mkWith('rt', ['hosts.view']);
    const v = await version(target);
    await tokenFor(caller, 'manager_web');
    const sessionId = callerSessions.get(`${caller}:manager_web`) as string;
    const held = await holdLock((c) => change(c, caller, sessionId));
    const pending = call('POST', `/operators/${target}/disable`, {
      as: caller,
      body: { version: v, reason: 'late' },
    });
    await waitUntilBlocked();
    await held.release();
    const reply = await pending;
    // Nothing changed, and nothing was audited: the refusal came before any write.
    expect((await row(target)).status).toBe('active');
    expect(await auditFor(target)).toEqual([]);
    return reply;
  }

  it('refuses a caller whose session was revoked while the request waited', async () => {
    const reply = await afterChange(async (c, _caller, sessionId) => {
      await c.query(
        `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_operator' WHERE id = $1`,
        [sessionId],
      );
    });
    problem(reply, 401, 'unauthenticated');
  });

  it('refuses a caller whose auth_version moved while the request waited', async () => {
    const reply = await afterChange(async (c, caller) => {
      await c.query('UPDATE operators SET auth_version = auth_version + 1 WHERE id = $1', [caller]);
    });
    problem(reply, 401, 'unauthenticated');
  });

  it('refuses a caller who lost operators.manage while the request waited', async () => {
    const reply = await afterChange(async (c, caller) => {
      await c.query('DELETE FROM operator_assignments WHERE operator_id = $1', [caller]);
    });
    problem(reply, 403, 'forbidden');
  });

  it('refuses a caller who was told to change the password while the request waited', async () => {
    const reply = await afterChange(async (c, caller) => {
      // The trigger raises auth_version (and keeps no session): the old token is refused as stale.
      await c.query('UPDATE operators SET must_change_password = true WHERE id = $1', [caller]);
    });
    expect([401, 403]).toContain(reply.status);
  });

  it('a failed audit entry fails closed: nothing changes and the key is not stored', async () => {
    const target = await mkWith('au', ['hosts.view']);
    await mkSession(target);
    const v = await version(target);
    const key = randomUUID();
    // The audit log refuses a reason that looks like a secret; the whole change is rolled back.
    const reply = await call('POST', `/operators/${target}/disable`, {
      as: admin,
      key,
      body: { version: v, reason: 'Bearer abcdefghijklmnopqrstuvwxyz0123456789ABCDEF' },
    });
    // The global answer of the problem filter for a reason the audit log refuses.
    problem(reply, 422, 'reason_not_allowed');
    expect((await row(target)).status).toBe('active');
    expect(await liveSessions(target)).toBe(1);
    expect(await q('SELECT 1 FROM idempotency_keys WHERE key = $1', [key])).toEqual([]);
    expect(await auditFor(target)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------- sessions, end to end

describe('sessions end as the sessions module intends (real access tokens)', () => {
  const login = async (username: string, password: string) => {
    const res = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    return {
      status: res.status,
      body: (await res.json()) as { operator: { mustChangePassword: boolean } },
    };
  };
  const authVersionOf = async (id: string) => Number((await row(id)).auth_version);
  const withToken = async (id: string, sessionId: string) =>
    ({
      authorization: `Bearer ${
        app
          .get(AccessTokenService)
          .sign({ sub: id, sid: sessionId, av: await authVersionOf(id) }, new Date()).token
      }`,
    }) as Record<string, string>;
  const getOwn = async (id: string, sessionId: string) =>
    (
      await fetch(`${base}/auth/sessions`, {
        headers: await withToken(id, sessionId),
      })
    ).status;

  it('a created operator signs in with the temporary password, once, until it ends', async () => {
    const username = name('tmp');
    const created = await call('POST', '/operators', {
      as: admin,
      body: { username, displayName: 'T', temporaryPassword: `${GOOD}-login` },
    });
    expect(created.status).toBe(201);
    const ok = await login(username, `${GOOD}-login`);
    if (ok.status !== 200)
      console.log(
        capture.text
          .split('\n')
          .filter((l) => /error|500/i.test(l))
          .slice(-3)
          .join('\n'),
      );
    expect(ok.status).toBe(200);
    expect(ok.body.operator.mustChangePassword).toBe(true);
    // P1-14 reads must_change_by: a password past its deadline cannot sign in.
    await q(`UPDATE operators SET must_change_by = now() - interval '1 minute' WHERE id = $1`, [
      created.body.id,
    ]);
    expect((await login(username, `${GOOD}-login`)).status).toBe(401);
    // An administrator's reset gives a new deadline and a working password again.
    const reset = await call('POST', `/operators/${created.body.id}/reset-password`, {
      as: admin,
      body: { version: await version(created.body.id), temporaryPassword: `${GOOD}-second` },
    });
    expect(reset.status).toBe(200);
    expect((await login(username, `${GOOD}-second`)).status).toBe(200);
  });

  it('disable and reset make the access tokens of the target useless at once', async () => {
    const t1 = await mkWith('tk1', ['operators.view']);
    const s1 = await mkSession(t1);
    expect(await getOwn(t1, s1)).toBe(200);
    expect(
      (
        await call('POST', `/operators/${t1}/disable`, {
          as: admin,
          body: { version: await version(t1), reason: 'gone' },
        })
      ).status,
    ).toBe(200);
    expect(await getOwn(t1, s1)).toBe(401);

    const t2 = await mkWith('tk2', ['operators.view']);
    const s2 = await mkSession(t2);
    expect(await getOwn(t2, s2)).toBe(200);
    expect(
      (
        await call('POST', `/operators/${t2}/reset-password`, {
          as: admin,
          body: { version: await version(t2), temporaryPassword: `${GOOD}-tk2` },
        })
      ).status,
    ).toBe(200);
    expect(await getOwn(t2, s2)).toBe(401);
  });

  it('removing mobile.use ends the mobile session only; DELETE ends all of them', async () => {
    const set = await mkSet('mob', ['mobile.use', 'operators.view']);
    const t = await mkOperator(name('mob'));
    await assign(t, set);
    const web = await mkSession(t, 'manager_web');
    const mobile = await mkSession(t, 'manager_mobile');
    expect(await getOwn(t, web)).toBe(200);
    expect(await getOwn(t, mobile)).toBe(200);
    const view = await mkSet('viewonly', ['operators.view']);
    const replaced = await call('PUT', `/operators/${t}/assignments`, {
      as: admin,
      body: { version: await version(t), assignments: [{ permissionSetId: view }] },
    });
    expect(replaced.status).toBe(200);
    expect(await getOwn(t, mobile)).toBe(401);
    expect(await getOwn(t, web)).toBe(200);
    const reasons = await q(
      'SELECT app, revoked_reason FROM operator_sessions WHERE id = ANY($1::uuid[]) ORDER BY app',
      [[web, mobile]],
    );
    expect(reasons).toEqual([
      { app: 'manager_mobile', revoked_reason: 'permission_revoked' },
      { app: 'manager_web', revoked_reason: null },
    ]);
    expect((await call('DELETE', `/operators/${t}/sessions`, { as: admin })).status).toBe(204);
    expect(await getOwn(t, web)).toBe(401);
  });
});

// ---------------------------------------------------------------------------- start-up

describe('production start-up', () => {
  it('starts with the required keys only, with the operators routes behind the permission guard', async () => {
    const port = await freePort();
    const exits: number[] = [];
    const errors: string[] = [];
    const running = await runApi({
      env: {
        ...validEnv,
        DATABASE_URL: sandbox.appUrl(),
        NODE_ENV: 'production',
        API_PORT: String(port),
        INTERNAL_PORT: String(await freePort()),
        LOG_LEVEL: 'silent',
        TRUST_PROXY: 'false',
        ...authEnv,
        IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
      },
      proc: { on: () => undefined, exit: (code: number) => void exits.push(code) },
      withDatabase: true,
      withAuth: true,
      stderr: (text: string) => void errors.push(text),
    });
    try {
      expect(errors.join('')).toBe('');
      expect(running).toBeDefined();
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/operators`);
      expect(res.status).toBe(401);
      const noToken = await fetch(`http://127.0.0.1:${port}/api/v1/operators`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID() },
        body: '{}',
      });
      expect(noToken.status).toBe(401);
    } finally {
      await running?.app.close();
      await running?.internalApp.close();
    }
  });
});

// ---------------------------------------------------------------------------- big changes, bad input

describe('large assignment changes are audited in full', () => {
  const keysOf = async (target: string) => {
    const rows = await auditFor(target, 'operator.assignments_replaced');
    const read = (field: 'added' | 'removed', side: 'new' | 'old') =>
      rows.flatMap((r) => {
        const change = (r.changes as Record<string, Record<string, string>>)[field];
        return change === undefined ? [] : (change[side] as string).split(',');
      });
    return { rows, added: read('added', 'new'), removed: read('removed', 'old') };
  };
  const manyBranches = async (n: number) => {
    const set = await mkSet('bulk', ['hosts.view']);
    const branches: string[] = [];
    for (let i = 0; i < n; i++) branches.push(await mkBranch());
    return { set, branches, keys: branches.map((b) => `${set}@${b}`) };
  };
  const put = (target: string, v: number, set: string, branches: string[]) =>
    call('PUT', `/operators/${target}/assignments`, {
      as: admin,
      body: {
        version: v,
        assignments: branches.map((b) => ({ permissionSetId: set, branchId: b })),
      },
    });

  it('100 assignments added, then all removed: both answer 200 and every entry is in the log', async () => {
    const { set, branches, keys } = await manyBranches(100);
    const target = await mkOperator(name('bulk'));
    const added = await put(target, await version(target), set, branches);
    expect(added.status).toBe(200);
    expect(added.body.assignments).toHaveLength(100);
    const removed = await put(target, added.body.version, set, []);
    expect(removed.status).toBe(200);
    expect(removed.body.assignments).toHaveLength(0);
    const log = await keysOf(target);
    expect([...log.added].sort()).toEqual([...keys].sort());
    expect([...log.removed].sort()).toEqual([...keys].sort());
    // Rows written in the same millisecond have no set order, so find the one with the counts.
    const counted = log.rows.find((r) => 'addedCount' in (r.changes as object));
    expect(counted?.changes).toMatchObject({ addedCount: { new: 100 } });
  });

  it('the 28-entry boundary (27 fitted the old single field) is recorded in full', async () => {
    for (const n of [27, 28]) {
      const { set, branches, keys } = await manyBranches(n);
      const target = await mkOperator(name('edge'));
      expect((await put(target, await version(target), set, branches)).status).toBe(200);
      const log = await keysOf(target);
      expect([...log.added].sort()).toEqual([...keys].sort());
    }
  });
});

describe('input that PostgreSQL would refuse is a 400, never a 500', () => {
  it('a session cursor with an impossible date, and a search text with a NUL', async () => {
    const id = await mkWith('bad', ['hosts.view']);
    for (const t of [
      '2026-13-45T10:00:00.000000Z',
      '2026-02-31T10:00:00.000000Z',
      '0000-01-01T10:00:00.000000Z',
    ]) {
      const cursor = encodeCursor({ t, i: randomUUID() });
      problem(
        await call('GET', `/operators/${id}/sessions?cursor=${cursor}`, { as: admin }),
        400,
        'validation_failed',
      );
    }
    problem(await call('GET', '/operators?q=%00', { as: admin }), 400, 'validation_failed');
    problem(await call('GET', '/operators?q=a%01b', { as: admin }), 400, 'validation_failed');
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

// ---------------------------------------------------------------------------- P1-37

describe('display names the database or the audit log would refuse (P1-37)', () => {
  const make = (displayName: string) =>
    call('POST', '/operators', {
      as: owner,
      body: { username: name('named'), displayName, temporaryPassword: 'temporary-password-1' },
    });
  const rename = (id: string, version: number, displayName: string) =>
    call('PATCH', `/operators/${id}`, { as: owner, body: { version, displayName } });
  // Double space, padding, zero-width joiner, soft hyphen, variation selector.
  const refused = ['Ana  Cruz', ' Ana', 'Ana ', 'Ana\u200dCruz', 'An\u00ada', 'Ana \u2764\ufe0f'];

  it('refuses them with 400 on create and rename, never a server error', async () => {
    const target = await make('Ana');
    expect(target.status).toBe(201);
    for (const displayName of [...refused, '\u{1F600}'.repeat(101)]) {
      for (const reply of [
        await make(displayName),
        await rename(target.body.id, target.body.version, displayName),
      ]) {
        problem(reply, 400, 'validation_failed');
        expect(reply.body.errors[0].pointer).toBe('/displayName');
      }
    }
  });

  it('accepts 100 emoji on create and rename, and audits them in full', async () => {
    const first = '\u{1F600}'.repeat(100);
    const second = '\u{1F3AE}'.repeat(100);
    const created = await make(first);
    expect(created.status).toBe(201);
    const renamed = await rename(created.body.id, created.body.version, second);
    expect(renamed.status).toBe(200);
    expect(renamed.body.displayName).toBe(second);
    const [entry] = await q(
      `SELECT changes FROM audit_log WHERE entity_id = $1 AND action = 'operator.updated'`,
      [created.body.id],
    );
    expect(entry?.changes).toEqual({ displayName: { old: first, new: second } });
  });
});

// ---------------------------------------------------------------- POST /operators/{id}/unlock-login

describe('POST /operators/:operatorId/unlock-login', () => {
  const body = { reason: 'Called the front desk' };
  const markers = async () =>
    Number(
      (await q(`SELECT count(*)::int AS n FROM login_attempts WHERE ip = '0.0.0.0'::inet`))[0]?.n,
    );
  const path = (id: string) => `/operators/${id}/unlock-login`;

  it('unlocks once per key, audits the session app, and accepts a disabled target', async () => {
    const target = await mkOperator(name('locked'), { status: 'disabled' });
    const before = await markers();
    const key = randomUUID();
    for (let i = 0; i < 2; i++) {
      const reply = await call('POST', path(target), {
        as: owner,
        app: 'manager_mobile',
        body,
        key,
      });
      expect(reply.status).toBe(204);
      expect(reply.body).toBeUndefined();
    }
    expect(await markers()).toBe(before + 1);
    expect(await auditFor(target, 'operator.login_unlocked')).toMatchObject([
      { actor_id: owner, app: 'manager_mobile', reason: body.reason },
    ]);
    expect((await row(target)).status).toBe('disabled');
  });

  it('refuses a non-owner before any lookup, the owner themself, and an unknown id', async () => {
    const before = await markers();
    problem(await call('POST', path(randomUUID()), { as: admin, body }), 403, 'owner_required');
    problem(await call('POST', path(owner), { as: owner, body }), 403, 'cannot_modify_self');
    problem(await call('POST', path(randomUUID()), { as: owner, body }), 404, 'not_found');
    problem(await call('POST', path(plain), { as: viewer, body }), 403, 'forbidden');
    problem(
      await call('POST', path(plain), { as: owner, body: { ...body, version: 1 } }),
      400,
      'validation_failed',
    );
    expect(await markers()).toBe(before);
  });
});
