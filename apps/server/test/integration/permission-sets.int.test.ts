/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- HTTP response bodies are JSON of unknown shape; each test checks the fields it needs (and the whole body against the contract schema). */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { OWNER_ONLY_PERMISSION_KEYS, PERMISSION_KEYS } from '@club/contracts';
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
  loadAuthConfig,
} from '../../src/modules/auth/index.js';
import { OperatorsModule } from '../../src/modules/operators/index.js';
import { addressOf, captureLogger, validEnv } from '../helpers.js';
import { Sandbox, rowsOf } from './sandbox.js';

/**
 * P1-18: the permission sets API against real PostgreSQL, through HTTP, with the real access
 * tokens, permission guard, sessions, audit service and idempotency store (harness as in
 * `operators.int.test.ts`).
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
let admin: string; // permission_sets.manage, operators.view + manage, hosts.view + control, mobile.use
let viewer: string; // operators.view only
let branchAdmin: string; // permission_sets.manage, but for one branch only
let branch1: string;
let branch2: string;

const ADMIN_KEYS = [
  'permission_sets.manage',
  'operators.view',
  'operators.manage',
  'hosts.view',
  'hosts.control',
  'mobile.use',
];

beforeAll(async () => {
  owner = await mkOwner('root');
  admin = await mkWith('admin', ADMIN_KEYS);
  viewer = await mkWith('viewer', ['operators.view']);
  branch1 = await mkBranch();
  branch2 = await mkBranch();
  branchAdmin = await mkWith('branchadmin', ['permission_sets.manage', 'hosts.view'], branch1);
});

const setRow = async (id: string) =>
  (await q('SELECT * FROM permission_sets WHERE id = $1', [id]))[0];
const setVersion = async (id: string) => (await setRow(id))?.version as number;
const keysOf = async (id: string) =>
  (
    await q(
      'SELECT permission_key FROM permission_set_items WHERE permission_set_id = $1 ORDER BY 1',
      [id],
    )
  ).map((r) => r.permission_key as string);
const authVersion = async (id: string) => Number((await row(id)).auth_version);
const unknownName = () => name('Set ');

const create = (as: string, body: unknown, key?: string | null) =>
  call('POST', '/permission-sets', { as, body, ...(key === undefined ? {} : { key }) });
const patch = (as: string, id: string, body: unknown) =>
  call('PATCH', `/permission-sets/${id}`, { as, body });
const remove = (as: string, id: string, v: number | string) =>
  call('DELETE', `/permission-sets/${id}?version=${v}`, { as });

interface Logged {
  readonly action: string;
  readonly actor_id: string;
  readonly changes: Record<string, { old?: unknown; new?: unknown }>;
}
const logOf = async (setId: string, action: string) =>
  ((await auditFor(setId, action)) as unknown as Logged[]).sort(
    (a, b) => Number(a.changes.part?.new) - Number(b.changes.part?.new),
  );
const listed = (rows: Logged[], field: 'added' | 'removed') =>
  rows.flatMap((r) => {
    const change = r.changes[field];
    const text = (field === 'added' ? change?.new : change?.old) as string | undefined;
    return text === undefined ? [] : text.split(',');
  });

// ---------------------------------------------------------------------------- create

describe('POST /permission-sets', () => {
  it('creates a set, audited, with the answer of the contract and no-store', async () => {
    const label = unknownName();
    const reply = await create(admin, {
      name: label,
      permissions: ['hosts.view', 'hosts.control'],
    });
    expect(reply.status).toBe(201);
    expectContract('PermissionSet', reply.body);
    expect(reply.body).toMatchObject({
      name: label,
      permissions: ['hosts.control', 'hosts.view'],
      version: 1,
    });
    expect(reply.body.systemKey).toBeUndefined();
    expect(reply.headers.get('cache-control')).toBe('no-store');
    const rows = await logOf(reply.body.id, 'permission_set.created');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: admin });
    expect(rows[0]?.changes).toMatchObject({
      name: { new: label },
      addedCount: { new: 2 },
      removedCount: { new: 0 },
      part: { new: 1 },
      partCount: { new: 1 },
    });
    expect(listed(rows, 'added')).toEqual(['hosts.control', 'hosts.view']);
  });

  it('records every key of a big set in full, in rows that name one change', async () => {
    const reply = await create(owner, { name: unknownName(), permissions: [...PERMISSION_KEYS] });
    expect(reply.status).toBe(201);
    const rows = await logOf(reply.body.id, 'permission_set.created');
    expect(rows.length).toBe(Math.ceil(PERMISSION_KEYS.length / 40));
    expect(new Set(rows.map((r) => r.changes.changeId?.new)).size).toBe(1);
    expect(listed(rows, 'added')).toEqual([...PERMISSION_KEYS].sort());
    // And removing them all, then deleting, records them again.
    const emptied = await patch(owner, reply.body.id, { version: 1, permissions: [] });
    expect(emptied.status).toBe(200);
    expect(listed(await logOf(reply.body.id, 'permission_set.updated'), 'removed')).toEqual(
      [...PERMISSION_KEYS].sort(),
    );
  });

  it('is idempotent: one set per key, 422 for another body, 400 without a key', async () => {
    const body = { name: unknownName(), permissions: ['hosts.view'] };
    const key = randomUUID();
    const first = await create(admin, body, key);
    const again = await create(admin, body, key);
    expect([first.status, again.status]).toEqual([201, 201]);
    expect(again.body).toEqual(first.body);
    expect(await q('SELECT 1 FROM permission_sets WHERE name = $1', [body.name])).toHaveLength(1);
    problem(await create(admin, { ...body, permissions: [] }, key), 422, 'idempotency_key_reused');
    problem(await create(admin, body, null), 400, 'idempotency_key_missing');
    // A replay is the first response, also after the set was changed or deleted (P1-37).
    expect((await patch(admin, first.body.id, { version: 1, permissions: [] })).status).toBe(200);
    expect((await create(admin, body, key)).body).toEqual(first.body);
    expect((await remove(admin, first.body.id, 2)).status).toBe(204);
    const later = await create(admin, body, key);
    expect([later.status, later.body]).toEqual([201, first.body]);
    expect(await q('SELECT 1 FROM permission_sets WHERE name = $1', [body.name])).toEqual([]);
  });

  it('refuses a name already in use, in any case, the Owner name included', async () => {
    const label = unknownName();
    expect((await create(admin, { name: label, permissions: [] })).status).toBe(201);
    for (const taken of [label, label.toUpperCase(), 'owner']) {
      problem(
        await create(admin, { name: taken, permissions: [] }),
        409,
        'permission_set_name_taken',
      );
    }
  });

  it('refuses unknown keys, bad names and unknown fields with 400, never 500', async () => {
    const bodies: unknown[] = [
      { name: 'ok1', permissions: ['hosts.fly'] },
      { name: 'ok2', permissions: ['hosts.view', 'hosts.view'] },
      { name: 'ok3', permissions: [null] },
      { name: 'ok4' },
      { name: 'ok5', permissions: [], systemKey: 'owner' },
      { name: 'a\u0000b', permissions: [] },
      { name: 'a\u0001b', permissions: [] },
      { name: ' padded', permissions: [] },
      { name: 'two  spaces', permissions: [] },
      { name: 'zero\u200bwidth', permissions: [] },
      { name: 'soft\u00adhyphen', permissions: [] },
      { name: 'lone\ud800', permissions: [] },
      { name: 'x'.repeat(101), permissions: [] },
      { name: 7, permissions: [] },
    ];
    for (const body of bodies) {
      problem(await create(owner, body), 400, 'validation_failed');
    }
  });

  it('cannot grant what the caller does not hold for all branches', async () => {
    const label = unknownName();
    problem(
      await create(admin, { name: label, permissions: ['hosts.view', 'payments.refund'] }),
      403,
      'cannot_grant_permission',
    );
    // Holding a key in one branch is not enough.
    const mixed = await mkWith('mixed', ['permission_sets.manage']);
    await assign(mixed, await mkSet('one', ['payments.take']), branch1);
    problem(
      await create(mixed, { name: label, permissions: ['payments.take'] }),
      403,
      'cannot_grant_permission',
    );
    expect(await q('SELECT 1 FROM permission_sets WHERE name = $1', [label])).toEqual([]);
  });

  it('is denied without permission_sets.manage for all branches', async () => {
    const set = await mkSet('denied', ['hosts.view']);
    const body = { name: unknownName(), permissions: [] };
    for (const who of [viewer, branchAdmin]) {
      problem(await create(who, body), 403, 'forbidden');
      problem(await patch(who, set, { version: 1, name: unknownName() }), 403, 'forbidden');
      problem(await remove(who, set, 1), 403, 'forbidden');
    }
    problem(await call('POST', '/permission-sets', { body }), 401, 'unauthenticated');
    problem(
      await call('PATCH', `/permission-sets/${set}`, { body: { version: 1 } }),
      401,
      'unauthenticated',
    );
    problem(await call('DELETE', `/permission-sets/${set}?version=1`), 401, 'unauthenticated');
    expect(await setVersion(set)).toBe(1);
  });
});

// ---------------------------------------------------------------------------- edit

describe('PATCH /permission-sets/{id}', () => {
  it('renames and changes the keys, audited with old and new, and bumps the version', async () => {
    const set = await mkSet('edit', ['hosts.view']);
    const old = (await setRow(set))?.name as string;
    const next = unknownName();
    const reply = await patch(admin, set, {
      version: 1,
      name: next,
      permissions: ['hosts.control'],
    });
    expect(reply.status).toBe(200);
    expectContract('PermissionSet', reply.body);
    expect(reply.body).toMatchObject({ name: next, permissions: ['hosts.control'], version: 2 });
    const rows = await logOf(set, 'permission_set.updated');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.changes).toMatchObject({
      name: { old, new: next },
      added: { new: 'hosts.control' },
      removed: { old: 'hosts.view' },
    });
  });

  it('a change of nothing writes nothing; a stale version is 409', async () => {
    const set = await mkSet('noop', ['hosts.view']);
    const holder = await mkOperator(name('noopholder'));
    await assign(holder, set);
    const before = await authVersion(holder);
    const same = await patch(admin, set, { version: 1, permissions: ['hosts.view'] });
    expect(same.status).toBe(200);
    expect(same.body.version).toBe(1);
    expect(await logOf(set, 'permission_set.updated')).toEqual([]);
    expect(await authVersion(holder)).toBe(before);
    problem(await patch(admin, set, { version: 2, name: unknownName() }), 409, 'stale_version');
  });

  it('refuses the Owner set, which keeps every permission but the owner-only ones', async () => {
    for (const who of [owner, admin]) {
      problem(
        await patch(who, ownerSetId, { version: 1, permissions: [] }),
        409,
        'system_permission_set_locked',
      );
      problem(
        await patch(who, ownerSetId, { version: 1, name: unknownName() }),
        409,
        'system_permission_set_locked',
      );
      problem(await remove(who, ownerSetId, 1), 409, 'system_permission_set_locked');
    }
    const list = await call('GET', '/permission-sets?limit=200', { as: viewer });
    const ownerSet = list.body.items.find((s: { systemKey?: string }) => s.systemKey === 'owner');
    expect(ownerSet.permissions).toEqual(
      PERMISSION_KEYS.filter(
        (key) => !(OWNER_ONLY_PERMISSION_KEYS as readonly string[]).includes(key),
      ),
    );
    expect(await keysOf(ownerSetId)).toEqual([]);
  });

  it('answers 404 for an unknown or malformed id, 400 for bad input and cursors', async () => {
    for (const id of [randomUUID(), 'nope', '%00']) {
      problem(await patch(admin, id, { version: 1 }), 404, 'not_found');
      problem(await remove(admin, id, 1), 404, 'not_found');
    }
    const set = await mkSet('bad', []);
    for (const body of [
      {},
      { version: 0 },
      { version: 1, name: 'a\u0000' },
      { version: 1, permissions: ['x.y'] },
      { version: 1, systemKey: 'owner' },
    ]) {
      problem(await patch(admin, set, body), 400, 'validation_failed');
    }
    for (const v of ['', 'abc', '0', '%00', '99999999999999999999']) {
      problem(await remove(admin, set, v), 400, 'validation_failed');
    }
    problem(
      await call('DELETE', `/permission-sets/${set}`, { as: admin }),
      400,
      'validation_failed',
    );
    for (const cursor of ['%00', 'zzz', Buffer.from('{"i":"x"}').toString('base64url')]) {
      problem(
        await call('GET', `/permission-sets?cursor=${cursor}`, { as: viewer }),
        400,
        'validation_failed',
      );
    }
  });

  it('refuses a name already in use, also when the case differs', async () => {
    const a = await mkSet('na', []);
    const taken = ((await setRow(await mkSet('nb', []))) as { name: string }).name;
    problem(
      await patch(admin, a, { version: 1, name: taken.toUpperCase() }),
      409,
      'permission_set_name_taken',
    );
    // Its own name in another case is a rename.
    const own = (await setRow(a))?.name as string;
    expect((await patch(admin, a, { version: 1, name: own.toUpperCase() })).status).toBe(200);
  });

  it('the editor must hold every permission of the resulting set', async () => {
    const weak = await mkSet('weak', ['hosts.view']);
    problem(
      await patch(admin, weak, { version: 1, permissions: ['hosts.view', 'payments.refund'] }),
      403,
      'cannot_grant_permission',
    );
    const strong = await mkSet('strong', ['payments.refund', 'hosts.view']);
    // Not even a rename, or a removal that leaves a key the editor lacks.
    problem(
      await patch(admin, strong, { version: 1, name: unknownName() }),
      403,
      'cannot_grant_permission',
    );
    problem(
      await patch(admin, strong, { version: 1, permissions: ['payments.refund'] }),
      403,
      'cannot_grant_permission',
    );
    // Removing a key needs holding it, also from a set nobody holds (P1-37).
    problem(
      await patch(admin, strong, { version: 1, permissions: ['hosts.view'] }),
      403,
      'cannot_grant_permission',
    );
    expect((await patch(owner, strong, { version: 1, permissions: ['hosts.view'] })).status).toBe(
      200,
    );
  });

  it('cannot widen a set the editor holds themselves', async () => {
    const mine = await mkSet('mine', ['permission_sets.manage']);
    const caller = await mkOperator(name('selfedit'));
    await assign(caller, mine);
    for (const key of ['payments.refund', 'operators.manage']) {
      problem(
        await patch(caller, mine, { version: 1, permissions: ['permission_sets.manage', key] }),
        403,
        'cannot_grant_permission',
      );
    }
    // Giving up a right is allowed, and ends the access token that carried it.
    expect((await patch(caller, mine, { version: 1, permissions: [] })).status).toBe(200);
    problem(await patch(caller, mine, { version: 2 }), 403, 'forbidden');
  });

  it('cannot take rights away from someone who outranks the editor', async () => {
    const shared = await mkSet('shared', ['hosts.view', 'hosts.control']);
    const stronger = await mkOperator(name('stronger'));
    await assign(stronger, shared);
    await assign(stronger, await mkSet('extra', ['payments.refund']), branch2);
    problem(
      await patch(admin, shared, { version: 1, permissions: ['hosts.view'] }),
      403,
      'target_outranks_caller',
    );
    const ownersToo = await mkSet('ownerstoo', ['hosts.view']);
    await assign(await mkOwner('holder'), ownersToo);
    problem(await patch(admin, ownersToo, { version: 1, permissions: [] }), 403, 'owner_required');
    expect((await patch(owner, ownersToo, { version: 1, permissions: [] })).status).toBe(200);
    expect(await keysOf(shared)).toEqual(['hosts.control', 'hosts.view']);
  });

  it('an organization-level key cannot enter a set assigned to one branch, archived included', async () => {
    for (const branch of [branch1, await mkBranch()]) {
      const set = await mkSet('branchy', ['hosts.view']);
      await assign(await mkOperator(name('bh')), set, branch);
      if (branch !== branch1) {
        await q(`UPDATE branches SET status = 'archived' WHERE id = $1`, [branch]);
      }
      const reply = await patch(owner, set, {
        version: 1,
        permissions: ['hosts.view', 'operators.view'],
      });
      problem(reply, 400, 'validation_failed');
      expect(reply.body.errors).toEqual([{ pointer: '/permissions', code: 'invalid_value' }]);
      expect(await keysOf(set)).toEqual(['hosts.view']);
    }
  });

  it('a change of keys raises auth_version of every holder, and of nobody else; a rename does not', async () => {
    const set = await mkSet('holders', ['hosts.view']);
    const a = await mkOperator(name('ha'));
    const b = await mkOperator(name('hb'), { status: 'disabled' });
    const other = await mkWith('other', ['hosts.view']);
    await assign(a, set, branch1);
    await assign(a, set, branch2);
    await assign(b, set);
    const before = await Promise.all([a, b, other].map(authVersion));
    expect((await patch(admin, set, { version: 1, name: unknownName() })).status).toBe(200);
    expect(await Promise.all([a, b, other].map(authVersion))).toEqual(before);
    const versions = await version(a);
    expect((await patch(admin, set, { version: 2, permissions: ['hosts.control'] })).status).toBe(
      200,
    );
    expect(await Promise.all([a, b, other].map(authVersion))).toEqual([
      before[0]! + 1,
      before[1]! + 1,
      before[2],
    ]);
    // The operator record did not change.
    expect(await version(a)).toBe(versions);
    const rows = await logOf(set, 'permission_set.updated');
    expect(rows.map((r) => r.changes.holderCount?.new).filter((n) => n !== undefined)).toEqual([2]);
  });

  it('removing the last mobile.use ends mobile sessions only, and only of those left without it', async () => {
    const set = await mkSet('mob', ['mobile.use', 'hosts.view']);
    const loses = await mkOperator(name('loses'));
    const keeps = await mkOperator(name('keeps'));
    await assign(loses, set);
    await assign(keeps, set);
    await assign(keeps, await mkSet('mob2', ['mobile.use']), branch2);
    for (const id of [loses, keeps]) {
      await mkSession(id, 'manager_web');
      await mkSession(id, 'manager_mobile');
    }
    expect((await patch(admin, set, { version: 1, permissions: ['hosts.view'] })).status).toBe(200);
    expect(await liveSessions(loses, 'manager_mobile')).toBe(0);
    expect(await liveSessions(loses, 'manager_web')).toBe(1);
    expect(await liveSessions(keeps, 'manager_mobile')).toBe(1);
    expect(
      await q(
        `SELECT revoked_reason FROM operator_sessions WHERE operator_id = $1 AND app = 'manager_mobile'`,
        [loses],
      ),
    ).toEqual([{ revoked_reason: 'permission_revoked' }]);
    const rows = await logOf(set, 'permission_set.updated');
    expect(rows[0]?.changes.sessionsRevokedCount).toEqual({ new: 1 });
  });

  it('an audit failure rolls the whole change back', async () => {
    const set = await mkSet('rollback', ['mobile.use']);
    const holder = await mkOperator(name('rb'));
    await assign(holder, set);
    await mkSession(holder, 'manager_mobile');
    const before = await authVersion(holder);
    await q(
      `ALTER TABLE audit_log ADD CONSTRAINT test_no_set_audit CHECK (entity_id <> '${set}') NOT VALID`,
    );
    try {
      const reply = await patch(admin, set, { version: 1, permissions: [] });
      expect(reply.status).toBe(500);
    } finally {
      await q('ALTER TABLE audit_log DROP CONSTRAINT test_no_set_audit');
    }
    expect(await keysOf(set)).toEqual(['mobile.use']);
    expect(await setVersion(set)).toBe(1);
    expect(await authVersion(holder)).toBe(before);
    expect(await liveSessions(holder, 'manager_mobile')).toBe(1);
  });
});

// ---------------------------------------------------------------------------- delete

describe('DELETE /permission-sets/{id}', () => {
  it('deletes an unused set and its keys, audited', async () => {
    const set = await mkSet('gone', ['hosts.view', 'payments.refund']);
    const label = (await setRow(set))?.name as string;
    problem(await remove(admin, set, 2), 409, 'stale_version');
    problem(await remove(admin, set, 1), 403, 'cannot_grant_permission');
    const reply = await remove(owner, set, 1);
    expect(reply.status).toBe(204);
    expect(reply.body).toBeUndefined();
    expect(await setRow(set)).toBeUndefined();
    expect(await keysOf(set)).toEqual([]);
    const rows = await logOf(set, 'permission_set.deleted');
    expect(rows[0]?.changes.name).toEqual({ old: label });
    expect(listed(rows, 'removed')).toEqual(['hosts.view', 'payments.refund']);
    problem(await remove(admin, set, 1), 404, 'not_found');
  });

  it('refuses a set in use, also by a disabled operator or in an archived branch', async () => {
    const archived = await mkBranch();
    for (const [status, branch] of [
      ['active', null],
      ['disabled', null],
      ['active', archived],
    ] as const) {
      const set = await mkSet('used', ['hosts.view']);
      await assign(await mkOperator(name('user'), { status }), set, branch);
      if (branch !== null) {
        await q(`UPDATE branches SET status = 'archived' WHERE id = $1`, [branch]);
      }
      problem(await remove(owner, set, 1), 409, 'permission_set_in_use');
      expect(await setRow(set)).toBeDefined();
      expect(await logOf(set, 'permission_set.deleted')).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------- the management lock

const WAIT = 300;
const stillWaiting = async (pending: Promise<unknown>) =>
  expect(
    await Promise.race([pending, new Promise((r) => setTimeout(() => r('waiting'), WAIT))]),
  ).toBe('waiting');

/** Sends while the management lock is held; `meanwhile` commits with the lock still ahead of it. */
async function behindLock(
  send: () => Promise<Reply>,
  meanwhile?: (c: Client) => Promise<void>,
): Promise<Reply> {
  const held = await holdLock(meanwhile);
  const pending = send();
  await stillWaiting(pending);
  await waitUntilBlocked();
  await held.release();
  return pending;
}

const insertAssignment = (c: Client, operatorId: string, setId: string, branch: string | null) =>
  c.query(
    'INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id) VALUES (uuidv7(), $1, $2, $3)',
    [operatorId, setId, branch],
  );

describe('the management lock (every write of a set)', () => {
  const writes: Record<string, () => Promise<(as: string) => Promise<Reply>>> = {
    'POST /permission-sets': () =>
      Promise.resolve((as: string) => create(as, { name: unknownName(), permissions: [] })),
    'PATCH /permission-sets/{id}': async () => {
      const set = await mkSet('lkp', []);
      return (as: string) => patch(as, set, { version: 1, name: unknownName() });
    },
    'DELETE /permission-sets/{id}': async () => {
      const set = await mkSet('lkd', []);
      return (as: string) => remove(as, set, 1);
    },
  };

  it.each(Object.keys(writes))('%s waits for it, and a read does not', async (endpoint) => {
    const send = await writes[endpoint]!();
    const held = await holdLock();
    const pending = send(admin);
    await stillWaiting(pending);
    await waitUntilBlocked();
    expect((await call('GET', '/permission-sets?limit=1', { as: viewer })).status).toBe(200);
    await held.release();
    expect([200, 201, 204]).toContain((await pending).status);
  });

  it.each(Object.keys(writes))(
    '%s reads the caller again: a revoked session, a moved auth_version, a lost permission',
    async (endpoint) => {
      const changes: [(c: Client, caller: string) => Promise<unknown>, number, string][] = [
        [
          (c, caller) =>
            c.query(
              `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_operator' WHERE operator_id = $1`,
              [caller],
            ),
          401,
          'unauthenticated',
        ],
        [
          (c, caller) =>
            c.query('UPDATE operators SET auth_version = auth_version + 1 WHERE id = $1', [caller]),
          401,
          'unauthenticated',
        ],
        [
          (c, caller) =>
            c.query('DELETE FROM operator_assignments WHERE operator_id = $1', [caller]),
          403,
          'forbidden',
        ],
      ];
      for (const [change, status, code] of changes) {
        const send = await writes[endpoint]!();
        const caller = await mkWith('lkc', ['permission_sets.manage']);
        const reply = await behindLock(
          () => send(caller),
          async (c) => void (await change(c, caller)),
        );
        problem(reply, status, code);
      }
    },
  );

  it('delete sees an assignment made while it waited', async () => {
    const set = await mkSet('race', ['hosts.view']);
    const target = await mkOperator(name('rt'));
    const reply = await behindLock(
      () => remove(admin, set, 1),
      async (c) => void (await insertAssignment(c, target, set, null)),
    );
    problem(reply, 409, 'permission_set_in_use');
  });

  it('an edit sees a holder added while it waited', async () => {
    const set = await mkSet('race', ['hosts.view']);
    const target = await mkOperator(name('rt'));
    const before = await authVersion(target);
    const reply = await behindLock(
      () => patch(admin, set, { version: 1, permissions: ['hosts.control'] }),
      async (c) => void (await insertAssignment(c, target, set, null)),
    );
    expect(reply.status).toBe(200);
    expect(await authVersion(target)).toBe(before + 1);
  });

  it('an edit sees a branch assignment made while it waited', async () => {
    const set = await mkSet('race', ['hosts.view']);
    const target = await mkOperator(name('rt'));
    const reply = await behindLock(
      () => patch(owner, set, { version: 1, permissions: ['operators.view'] }),
      async (c) => void (await insertAssignment(c, target, set, branch1)),
    );
    problem(reply, 400, 'validation_failed');
    expect(await keysOf(set)).toEqual(['hosts.view']);
  });

  it('an assignment sees a set edit and a set delete made while it waited', async () => {
    const assigner = await mkWith('asg', ['operators.manage', 'hosts.view']);
    const set = await mkSet('race', ['hosts.view']);
    const target = await mkOperator(name('rt'));
    const put = async () => {
      const v = await version(target);
      return () =>
        call('PUT', `/operators/${target}/assignments`, {
          as: assigner,
          body: { version: v, assignments: [{ permissionSetId: set }] },
        });
    };
    const widened = await behindLock(
      await put(),
      async (c) =>
        void (await c.query(`INSERT INTO permission_set_items VALUES ($1, 'payments.refund')`, [
          set,
        ])),
    );
    problem(widened, 403, 'cannot_grant_permission');
    const deleted = await behindLock(
      await put(),
      async (c) => void (await c.query('DELETE FROM permission_sets WHERE id = $1', [set])),
    );
    problem(deleted, 400, 'validation_failed');
  });

  it('parallel requests give the result of one of the two serial orders', async () => {
    const put = (target: string, v: number, permissionSetId: string, branchId?: string) =>
      call('PUT', `/operators/${target}/assignments`, {
        as: owner,
        body: {
          version: v,
          assignments: [{ permissionSetId, ...(branchId === undefined ? {} : { branchId }) }],
        },
      });
    for (let round = 0; round < 8; round++) {
      // Assignment to one branch against an edit that adds an organization-level key.
      const set = await mkSet('par', ['hosts.view']);
      const target = await mkOperator(name('par'));
      const v = await version(target);
      const [assigned, edited] = await Promise.all([
        put(target, v, set, branch1),
        patch(owner, set, { version: 1, permissions: ['operators.view'] }),
      ]);
      expect([`200,400`, `400,200`]).toContain(`${assigned.status},${edited.status}`);

      // Assignment against a delete.
      const doomed = await mkSet('par', ['hosts.view']);
      const other = await mkOperator(name('par'));
      const w = await version(other);
      const [given, gone] = await Promise.all([put(other, w, doomed), remove(owner, doomed, 1)]);
      expect([`200,409`, `400,204`]).toContain(`${given.status},${gone.status}`);

      // Removal of the assignment against a delete.
      const [taken, removed] = await Promise.all([
        call('PUT', `/operators/${other}/assignments`, {
          as: owner,
          body: { version: await version(other), assignments: [] },
        }),
        given.status === 200 ? remove(owner, doomed, 1) : Promise.resolve(undefined),
      ]);
      expect(taken.status).toBe(200);
      if (removed !== undefined) expect([204, 409]).toContain(removed.status);
    }
  });

  it('two edits of one set with the same version: one wins, one is stale', async () => {
    const set = await mkSet('twice', []);
    const replies = await Promise.all([
      patch(owner, set, { version: 1, permissions: ['hosts.view'] }),
      patch(admin, set, { version: 1, permissions: ['hosts.control'] }),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await keysOf(set)).toHaveLength(1);
  });

  it('an edit waits for an ordinary write that holds the set, and both finish', async () => {
    const set = await mkSet('shared', ['hosts.view']);
    const holder = await mkOperator(name('hold'));
    await assign(holder, set);
    // As `loadForUpdateIn` of the holder: operator row, then set row, FOR SHARE.
    const client = await sandbox.superClient();
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM operators WHERE id = $1 FOR SHARE', [holder]);
    const pending = patch(admin, set, { version: 1, permissions: ['hosts.control'] });
    await stillWaiting(pending);
    // The edit must not hold the set row while it waits for the holder.
    await client.query('SELECT 1 FROM permission_sets WHERE id = $1 FOR SHARE NOWAIT', [set]);
    await client.query('COMMIT');
    await client.end();
    expect((await pending).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------- P1-37

describe('a set nobody is assigned to is still protected (P1-37)', () => {
  it('rule-10 emptying, renaming or deleting it needs the permissions it holds now', async () => {
    const set = await mkSet('unused', ['payments.refund']);
    const before = await setRow(set);
    for (const attempt of [
      () => patch(admin, set, { version: 1, permissions: [] }),
      () => patch(admin, set, { version: 1, permissions: ['hosts.view'] }),
      () => patch(admin, set, { version: 1, name: unknownName() }),
      () => remove(admin, set, 1),
    ]) {
      problem(await attempt(), 403, 'cannot_grant_permission');
    }
    expect(await setRow(set)).toEqual(before);
    expect(await keysOf(set)).toEqual(['payments.refund']);
    expect(await auditFor(set)).toEqual([]);
    // Who holds the keys may do all of it.
    expect((await patch(owner, set, { version: 1, name: unknownName() })).status).toBe(200);
    expect((await remove(owner, set, 2)).status).toBe(204);
  });
});
