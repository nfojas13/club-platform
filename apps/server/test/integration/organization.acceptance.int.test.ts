/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument -- HTTP response bodies are JSON of unknown shape; each test checks the fields it needs (and bodies against the contract schema). */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { isIsoCurrencyCode } from '@club/domain';
import { hash } from '@node-rs/argon2';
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
 * P1-19 acceptance tests (organization and branches API) and the P1-37 item "refresh ignores
 * `mobile.use` held only on archived branches". Written from docs/PLAN.md, spec rules 10 (append-only
 * audit trail) and 11 (double submits, concurrent edits), the contract (/organization, /branches) and
 * ADR 0017. The application is started the way production starts it (`runApi`).
 *
 * Decision of the human (2026-12-23) that overrides the plan's wording: the currency can NEVER be
 * changed through the API. There is no "money records exist" hook; a request carrying `currency` is
 * refused.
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
const PASSWORD = 'correct horse battery staple';

let sandbox: Sandbox;
let app: INestApplication;
let internalApp: INestApplication;
let base: string;
let ownerSetId: string;
let organizationId: string;
let passwordHash: string;
let counter = 0;
const name = (prefix: string) => `${prefix}${++counter}`;
const code = () => `C${String(++counter).padStart(5, '0')}`;
const asSuper = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.superUrl(), work);
const q = (text: string, values?: unknown[]) => asSuper((c) => rowsOf(c, text, values));

let owner: string;
let orgViewer: string; // organization.view + branches.view, all branches
let orgManager: string; // organization.view/manage + branches.view/manage, all branches
let plain: string; // hosts.view only, all branches

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  passwordHash = await hash(PASSWORD, { memoryCost: 19456, timeCost: 2, parallelism: 1 });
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
      AUTH_REFRESH_MIN_ROTATION_SECONDS: '0',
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

  organizationId = (
    await q("INSERT INTO organization (id, name) VALUES (uuidv7(), 'Pixel Arena') RETURNING id")
  )[0]?.id as string;
  ownerSetId = (await q("SELECT id FROM permission_sets WHERE system_key = 'owner'"))[0]
    ?.id as string;
  owner = await mkOperator(name('root'));
  await assign(owner, ownerSetId);
  orgViewer = await mkWith('orgviewer', ['organization.view', 'branches.view']);
  orgManager = await mkWith('orgmanager', [
    'organization.view',
    'organization.manage',
    'branches.view',
    'branches.manage',
  ]);
  plain = await mkWith('plain', ['hosts.view']);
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

async function mkBranch(status: 'active' | 'archived' = 'active'): Promise<string> {
  const c = code();
  return (
    await q(
      'INSERT INTO branches (id, code, name, status) VALUES (uuidv7(), $1, $1, $2) RETURNING id',
      [c, status],
    )
  )[0]?.id as string;
}
const archiveInDb = (id: string) =>
  q(`UPDATE branches SET status = 'archived', version = version + 1 WHERE id = $1`, [id]);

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

async function mkSession(
  operatorId: string,
  appName = 'manager_web',
  refreshToken: string = randomUUID(),
): Promise<string> {
  return (
    await q(
      `INSERT INTO operator_sessions (id, operator_id, app, device_label, refresh_token_hash, created_at,
                                      last_used_at, expires_at, absolute_expires_at)
       VALUES (uuidv7(), $1, $2, 'Test', $3, now() - interval '1 hour', now() - interval '1 hour',
               now() + interval '6 days', now() + interval '29 days') RETURNING id`,
      [operatorId, appName, createHash('sha256').update(refreshToken).digest('hex')],
    )
  )[0]?.id as string;
}

// ---------------------------------------------------------------------------- state readers

const branchRow = async (id: string) =>
  (await q('SELECT code, name, status, version FROM branches WHERE id = $1', [id]))[0] as
    { code: string; name: string; status: string; version: number } | undefined;
const orgRow = async () =>
  (await q('SELECT * FROM organization'))[0] as {
    id: string;
    name: string;
    currency: string;
    time_zone: string;
    default_locale: string;
    version: number;
  };
const orgVersion = async () => (await orgRow()).version;
const branchCount = async () => Number((await q('SELECT count(*)::int AS n FROM branches'))[0]?.n);
const activeCount = async () =>
  Number((await q(`SELECT count(*)::int AS n FROM branches WHERE status = 'active'`))[0]?.n);
const byCode = (c: string) => q('SELECT id FROM branches WHERE lower(code) = lower($1)', [c]);
const auditFor = (entityId: string, action?: string) =>
  q(
    'SELECT * FROM audit_log WHERE entity_id = $1 AND ($2::text IS NULL OR action = $2) ORDER BY occurred_at, id',
    [entityId, action ?? null],
  );
const changeAuditCount = async () =>
  Number(
    (
      await q(
        `SELECT count(*)::int AS n FROM audit_log WHERE action LIKE 'branch.%' OR action LIKE 'organization.%'`,
      )
    )[0]?.n,
  );
const operatorVersion = async (operatorId: string) =>
  (await q('SELECT version FROM operators WHERE id = $1', [operatorId]))[0]?.version as number;
const assignedBranches = async (operatorId: string) =>
  (await q('SELECT branch_id FROM operator_assignments WHERE operator_id = $1', [operatorId])).map(
    (r) => r.branch_id as string | null,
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
  /** A token the test already holds (an old one, or one that a sign-in returned). */
  bearer?: string;
  app?: string;
  body?: unknown;
  raw?: string;
  contentType?: string;
  key?: string | null;
}
async function call(method: string, path: string, options: CallOptions = {}): Promise<Reply> {
  const headers: Record<string, string> = {};
  const sent =
    options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  if (sent !== undefined) headers['content-type'] = options.contentType ?? 'application/json';
  if (options.as !== undefined) {
    headers.authorization = `Bearer ${await tokenFor(options.as, options.app ?? 'manager_web')}`;
  }
  if (options.bearer !== undefined) headers.authorization = `Bearer ${options.bearer}`;
  if (method === 'POST' && options.key !== null) {
    headers['idempotency-key'] = options.key ?? randomUUID();
  }
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(sent === undefined ? {} : { body: sent }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text === '' ? undefined : (JSON.parse(text) as unknown),
    headers: res.headers,
  };
}

const actor = (as: string | undefined) => (as === undefined ? {} : { as });
const getOrg = (as?: string) => call('GET', '/organization', actor(as));
const patchOrg = (as: string | undefined, body: unknown) =>
  call('PATCH', '/organization', { ...actor(as), body });
const list = (as: string | undefined, query = '') => call('GET', `/branches${query}`, actor(as));
const getBranch = (as: string | undefined, id: string) => call('GET', `/branches/${id}`, actor(as));
const create = (
  as: string | undefined,
  body: unknown,
  extra: { key?: string | null; app?: string } = {},
) => call('POST', '/branches', { ...actor(as), body, ...extra });
const patch = (as: string | undefined, id: string, body: unknown) =>
  call('PATCH', `/branches/${id}`, { ...actor(as), body });
const archive = (
  as: string | undefined,
  id: string,
  body: unknown,
  extra: { key?: string | null; app?: string } = {},
) => call('POST', `/branches/${id}/archive`, { ...actor(as), body, ...extra });
const putAssignments = (
  as: string,
  target: string,
  v: number,
  assignments: { permissionSetId: string; branchId?: string }[],
) => call('PUT', `/operators/${target}/assignments`, { as, body: { version: v, assignments } });

/** The CurrentOperator a web login answers with. */
async function currentOperator(
  operatorId: string,
): Promise<{ organization: unknown; permissions: unknown[] }> {
  const row = (
    await q('UPDATE operators SET password_hash = $2 WHERE id = $1 RETURNING username', [
      operatorId,
      passwordHash,
    ])
  )[0];
  const reply = await call('POST', '/auth/login', {
    key: null,
    body: { username: row?.username, password: PASSWORD },
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  expectContract('CurrentOperator', reply.body.operator);
  return reply.body.operator as { organization: unknown; permissions: unknown[] };
}

const problem = (reply: Reply, status: number, errorCode: string) => {
  expect({ status: reply.status, code: reply.body?.code }).toEqual({ status, code: errorCode });
};
const noStore = (reply: Reply) => {
  expect(reply.headers.get('cache-control')).toBe('no-store');
  expect(reply.headers.get('pragma')).toBe('no-cache');
};
const ids = (reply: Reply) => (reply.body.items as { id: string }[]).map((i) => i.id);
async function listAll(as: string, limit: number, extra = ''): Promise<string[]> {
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page: Reply = await list(
      as,
      `?limit=${limit}${extra}${cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
    );
    expect(page.status).toBe(200);
    expectContract('BranchList', page.body);
    expect(page.body.items.length).toBeLessThanOrEqual(limit);
    seen.push(...ids(page));
    cursor = page.body.page.nextCursor as string | undefined;
  } while (cursor !== undefined && seen.length < 2000);
  return seen;
}

/** Holds the management lock of the operators API until `release` (a commit). */
async function holdLock() {
  const client = await sandbox.superClient();
  await client.query('BEGIN');
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('club.management', 0))`);
  return {
    async release(): Promise<void> {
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

// ============================================================================ access

describe('access: each of the six operations is enforced in the API', () => {
  interface Endpoint {
    title: string;
    needs: string;
    /** The status of an allowed call. */
    ok: number;
    write: boolean;
    send: (as: string | undefined, branchId: string) => Promise<Reply>;
  }
  const endpoints: Endpoint[] = [
    {
      title: 'GET /organization',
      needs: 'organization.view',
      ok: 200,
      write: false,
      send: (as) => getOrg(as),
    },
    {
      title: 'PATCH /organization',
      needs: 'organization.manage',
      ok: 200,
      write: true,
      send: async (as) => patchOrg(as, { version: await orgVersion(), name: name('Org') }),
    },
    {
      title: 'GET /branches',
      needs: 'branches.view',
      ok: 200,
      write: false,
      send: (as) => list(as),
    },
    {
      title: 'POST /branches',
      needs: 'branches.manage',
      ok: 201,
      write: true,
      send: (as) => create(as, { code: code(), name: 'Access' }),
    },
    {
      title: 'GET /branches/{id}',
      needs: 'branches.view',
      ok: 200,
      write: false,
      send: (as, id) => getBranch(as, id),
    },
    {
      title: 'PATCH /branches/{id}',
      needs: 'branches.manage',
      ok: 200,
      write: true,
      send: (as, id) => patch(as, id, { version: 1, name: name('Patched') }),
    },
    {
      title: 'POST /branches/{id}/archive',
      needs: 'branches.manage',
      ok: 200,
      write: true,
      send: (as, id) => archive(as, id, { version: 1 }),
    },
  ];

  describe.each(endpoints)('$title', ({ send, needs, ok, write }) => {
    const snapshot = async (target: string) => ({
      org: await orgRow(),
      branch: await branchRow(target),
      branches: await branchCount(),
      audits: await changeAuditCount(),
    });

    it(`allowed: a holder of ${needs} only, in all branches, and an owner`, async () => {
      const only = await mkWith('only', [needs]);
      for (const who of [only, owner]) {
        const reply = await send(who, await mkBranch());
        expect(reply.status, JSON.stringify(reply.body)).toBe(ok);
        noStore(reply);
      }
    });

    it('signed out: 401 unauthenticated, nothing changes', async () => {
      const target = await mkBranch();
      const before = await snapshot(target);
      problem(await send(undefined, target), 401, 'unauthenticated');
      expect(await snapshot(target)).toEqual(before);
    });

    it('without the permission: 403 forbidden, nothing changes', async () => {
      const target = await mkBranch();
      const who = write ? [plain, orgViewer] : [plain];
      for (const operator of who) {
        const before = await snapshot(target);
        problem(await send(operator, target), 403, 'forbidden');
        expect(await snapshot(target)).toEqual(before);
      }
    });

    it('a caller who must change their password: 403 password_change_required', async () => {
      const target = await mkBranch();
      const fresh = await mkOperator(name('fresh'), true);
      await assign(fresh, ownerSetId);
      const before = await snapshot(target);
      problem(await send(fresh, target), 403, 'password_change_required');
      expect(await snapshot(target)).toEqual(before);
    });
  });

  it('organization scope: organization.view/manage in one branch only is 403, nothing changes', async () => {
    const branch = await mkBranch();
    const local = await mkWith('localorg', ['organization.view', 'organization.manage'], branch);
    const before = await orgRow();
    problem(await getOrg(local), 403, 'forbidden');
    problem(
      await patchOrg(local, { version: before.version, name: 'Taken over' }),
      403,
      'forbidden',
    );
    expect(await orgRow()).toEqual(before);
  });

  it('organization scope: a branch manager cannot create a branch', async () => {
    const local = await mkWith('localmgr', ['branches.view', 'branches.manage'], await mkBranch());
    const before = await branchCount();
    problem(await create(local, { code: code(), name: 'Mine' }), 403, 'forbidden');
    expect(await branchCount()).toBe(before);
  });

  it('archiving needs branches.manage in an all-branches assignment: own, another and unknown branch are all 403', async () => {
    const own = await mkBranch();
    const other = await mkBranch();
    const local = await mkWith('localarch', ['branches.view', 'branches.manage'], own);
    for (const target of [own, other, randomUUID()]) {
      problem(await archive(local, target, { version: 1 }), 403, 'forbidden');
    }
    expect((await branchRow(own))?.status).toBe('active');
    expect((await branchRow(other))?.status).toBe('active');
    expect(await auditFor(own)).toEqual([]);
    // Holding view in all branches does not turn the branch-level manage into an organization-level one.
    await assign(local, await mkSet('allview', ['branches.view']));
    problem(await archive(local, own, { version: 1 }), 403, 'forbidden');
    expect((await branchRow(own))?.status).toBe('active');
  });
});

// ============================================================================ branch scope

describe('criterion: operators see only their branches (404, nothing revealed)', () => {
  let a: string;
  let b: string;
  let c: string;
  let local: string; // view + manage in a
  let twoViews: string; // view in a and c

  beforeAll(async () => {
    a = await mkBranch();
    b = await mkBranch();
    c = await mkBranch();
    local = await mkWith('scoped', ['branches.view', 'branches.manage'], a);
    twoViews = await mkWith('two', ['branches.view'], a);
    await assign(twoViews, await mkSet('twoc', ['branches.view']), c);
  });

  it('lists only the branches held, in every page size and with a status filter', async () => {
    const one = await list(local);
    expect(one.status).toBe(200);
    expectContract('BranchList', one.body);
    expect(ids(one)).toEqual([a]);
    expect((await listAll(twoViews, 1)).sort()).toEqual([a, c].sort());
    expect(ids(await list(local, '?status=active'))).toEqual([a]);
    expect(ids(await list(local, '?status=archived'))).toEqual([]);
  });

  it('an all-branches holder sees every branch once, across pages', async () => {
    const seen = await listAll(orgViewer, 2);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBe(await branchCount());
  });

  it('GET and PATCH of another branch answer exactly like an unknown id', async () => {
    expect((await getBranch(local, a)).status).toBe(200);
    const shape = (r: Reply) => ({
      status: r.status,
      code: r.body.code,
      title: r.body.title,
      detail: r.body.detail,
      errors: r.body.errors,
    });
    const unknown = randomUUID();
    for (const send of [
      (id: string) => getBranch(local, id),
      (id: string) => patch(local, id, { version: 1, name: 'Hijack' }),
      // A wrong version must not tell the caller that the branch exists.
      (id: string) => patch(local, id, { version: 7, name: 'Hijack' }),
    ]) {
      const other = await send(b);
      const missing = await send(unknown);
      problem(other, 404, 'not_found');
      expect(shape(other)).toEqual(shape(missing));
      expect(JSON.stringify(other.body)).not.toContain((await branchRow(b))?.code);
    }
    expect(await branchRow(b)).toMatchObject({ version: 1, status: 'active' });
    expect(await auditFor(b)).toEqual([]);
  });

  it('manage in one branch does not extend to a branch that is only viewed', async () => {
    const mixed = await mkWith('mixed', ['branches.manage', 'branches.view'], a);
    await assign(mixed, await mkSet('viewb', ['branches.view']), b);
    expect((await getBranch(mixed, b)).status).toBe(200);
    problem(await patch(mixed, b, { version: 1, name: 'Hijack' }), 404, 'not_found');
    expect((await branchRow(b))?.version).toBe(1);
  });

  it('a branch manager can rename their own branch', async () => {
    const own = await mkBranch();
    const manager = await mkWith('renamer', ['branches.manage'], own);
    const reply = await patch(manager, own, { version: 1, name: 'My place' });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ id: own, name: 'My place', version: 2 });
  });

  it('404 for an unknown or malformed id', async () => {
    for (const id of [randomUUID(), 'not-a-uuid', '1']) {
      problem(await getBranch(owner, id), 404, 'not_found');
      problem(await patch(owner, id, { version: 1, name: 'x' }), 404, 'not_found');
      problem(await archive(owner, id, { version: 1 }), 404, 'not_found');
    }
  });

  it('bad list queries are 400', async () => {
    for (const query of [
      '?limit=0',
      '?limit=201',
      '?limit=abc',
      '?status=deleted',
      '?cursor=%00',
      '?cursor=nonsense',
      `?cursor=${'x'.repeat(513)}`,
    ]) {
      const reply = await list(owner, query);
      expect({ query, status: reply.status }).toEqual({ query, status: 400 });
    }
  });
});

// ============================================================================ organization

describe('the organization: read and change', () => {
  it('GET returns the contract shape with an ISO currency', async () => {
    const reply = await getOrg(orgViewer);
    expect(reply.status).toBe(200);
    noStore(reply);
    expectContract('Organization', reply.body);
    const row = await orgRow();
    expect(reply.body).toEqual({
      id: organizationId,
      name: row.name,
      currency: 'PHP',
      timeZone: row.time_zone,
      defaultLocale: row.default_locale,
      version: row.version,
      webIdleSignOutMinutes: 30,
      callerAccess: { changeWebIdleSignOut: false },
    });
  });

  it('changes name, time zone and language; the version goes up; GET and a new login show it', async () => {
    const v = await orgVersion();
    const reply = await patchOrg(orgManager, {
      version: v,
      name: 'Arena Two',
      timeZone: 'Asia/Tokyo',
      defaultLocale: 'fil',
    });
    expect(reply.status).toBe(200);
    expectContract('Organization', reply.body);
    expect(reply.body).toMatchObject({
      name: 'Arena Two',
      timeZone: 'Asia/Tokyo',
      defaultLocale: 'fil',
      currency: 'PHP',
      version: v + 1,
    });
    expect((await getOrg(orgViewer)).body).toEqual(reply.body);
    const me = await currentOperator(plain);
    expect(me.organization).toMatchObject({ name: 'Arena Two', timeZone: 'Asia/Tokyo' });
  });

  it('a request with only some fields leaves the others alone', async () => {
    const before = await orgRow();
    expect((await patchOrg(owner, { version: before.version, name: 'Only name' })).status).toBe(
      200,
    );
    const after = await orgRow();
    expect(after).toMatchObject({
      name: 'Only name',
      time_zone: before.time_zone,
      default_locale: before.default_locale,
      currency: before.currency,
    });
  });

  it('refuses bad bodies with 400 and changes nothing', async () => {
    const before = await orgRow();
    const v = before.version;
    for (const body of [
      {},
      { name: 'No version' },
      { version: '1', name: 'x' },
      { version: 0, name: 'x' },
      { version: 1.5, name: 'x' },
      { version: 2147483648, name: 'x' },
      { version: v, name: '' },
      { version: v, name: 'x'.repeat(101) },
      { version: v, name: 'a\u0000b' },
      { version: v, name: 'a\u202eb' },
      { version: v, name: null },
      { version: v, timeZone: null },
      { version: v, defaultLocale: 'english' },
      { version: v, defaultLocale: 'EN' },
      { version: v, id: randomUUID() },
      [],
    ]) {
      const reply = await patchOrg(owner, body);
      expect({ body, status: reply.status }).toEqual({ body, status: 400 });
    }
    expect(await orgRow()).toEqual(before);
  });
});

describe('criterion: only valid IANA time zones are accepted', () => {
  it.each([
    'Asia/Manila',
    'Europe/London',
    'America/New_York',
    'America/Argentina/Buenos_Aires',
    'Australia/Lord_Howe',
    'Asia/Kolkata',
    'Asia/Ho_Chi_Minh',
    'Asia/Kathmandu',
    'Asia/Yangon',
    'Europe/Kyiv',
  ])('accepts the current IANA name %s and stores it as sent', async (timeZone) => {
    const reply = await patchOrg(owner, { version: await orgVersion(), timeZone });
    expect({ status: reply.status, timeZone: reply.body?.timeZone }).toEqual({
      status: 200,
      timeZone,
    });
    expect((await orgRow()).time_zone).toBe(timeZone);
  });

  it.each([
    'Mars/Olympus_Mons',
    'Asia/Gotham',
    'Asia',
    'Manila',
    'asia/manila',
    'ASIA/MANILA',
    'Asia/Manila/',
    '/Asia/Manila',
    'Asia//Manila',
    'Asia/Manila ',
    '+08:00',
    '+0800',
    '-05',
    'GMT+8',
    'UTC+8',
    '../Asia/Manila',
    'null',
    'constructor',
    '__proto__',
    '',
    'x'.repeat(65),
  ])('refuses %j with 400 validation_failed', async (timeZone) => {
    const before = await orgRow();
    const reply = await patchOrg(owner, { version: before.version, timeZone });
    problem(reply, 400, 'validation_failed');
    expect((reply.body.errors as { pointer: string }[]).map((e) => e.pointer)).toContain(
      '/timeZone',
    );
    expect(await orgRow()).toEqual(before);
  });
});

describe('criterion: only ISO currency codes; the currency can never be changed', () => {
  it.each(['USD', 'PHP', 'JPY', 'XYZ', 'php', ''])(
    'PATCH carrying currency %j is refused: 400 validation_failed, unknown_field at /currency',
    async (currency) => {
      const before = await orgRow();
      const audits = await changeAuditCount();
      for (const extra of [{}, { name: 'Smuggled' }]) {
        const reply = await patchOrg(owner, { version: before.version, currency, ...extra });
        problem(reply, 400, 'validation_failed');
        expect(reply.body.errors).toContainEqual({ pointer: '/currency', code: 'unknown_field' });
      }
      expect(await orgRow()).toEqual(before);
      expect(await changeAuditCount()).toBe(audits);
    },
  );

  it('the ISO 4217 check of the domain package accepts real codes only', () => {
    for (const good of ['PHP', 'USD', 'EUR', 'JPY', 'KWD', 'IDR', 'VND', 'SGD', 'INR', 'GBP']) {
      expect({ good, ok: isIsoCurrencyCode(good) }).toEqual({ good, ok: true });
    }
    for (const bad of ['', 'PH', 'PHPP', 'php', 'XYZ', 'ABC', 'AAA', '123', 'PHP ', 'BTC']) {
      expect({ bad, ok: isIsoCurrencyCode(bad) }).toEqual({ bad, ok: false });
    }
  });
});

// ============================================================================ create and edit

describe('branches: create and rename', () => {
  it('creates a branch: 201, contract body, active, version 1, readable', async () => {
    const c = code();
    const reply = await create(orgManager, { code: c, name: 'Makati' });
    expect(reply.status).toBe(201);
    noStore(reply);
    expectContract('Branch', reply.body);
    expect(reply.body).toMatchObject({ code: c, name: 'Makati', status: 'active', version: 1 });
    expect((await getBranch(orgViewer, reply.body.id)).body).toEqual(reply.body);
    expect(await listAll(orgViewer, 200)).toContain(reply.body.id);
  });

  it('409 branch_code_taken for a used code, also the code of an archived branch', async () => {
    for (const status of ['active', 'archived'] as const) {
      const taken = (await branchRow(await mkBranch(status)))?.code as string;
      const before = await branchCount();
      problem(await create(owner, { code: taken, name: 'Again' }), 409, 'branch_code_taken');
      expect(await branchCount()).toBe(before);
    }
  });

  it('case: a taken code in lower or mixed case never makes a second branch', async () => {
    const c = `MNL-${++counter}`;
    expect((await create(owner, { code: c, name: 'First' })).status).toBe(201);
    for (const variant of [c.toLowerCase(), `Mnl-${c.slice(4)}`]) {
      // The contract allows upper case only, so the answer is the validation one.
      problem(await create(owner, { code: variant, name: 'Second' }), 400, 'validation_failed');
    }
    expect(await byCode(c)).toHaveLength(1);
  });

  it('two creations of one code at the same moment: one 201, one 409 branch_code_taken', async () => {
    for (let round = 0; round < 8; round++) {
      const c = code();
      const replies = await Promise.all([
        create(owner, { code: c, name: 'One' }),
        create(orgManager, { code: c, name: 'Two' }),
      ]);
      expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(replies.find((r) => r.status === 409)?.body.code).toBe('branch_code_taken');
      expect(await byCode(c)).toHaveLength(1);
    }
  });

  it('refuses bad create bodies with 400 and creates nothing', async () => {
    const before = await branchCount();
    for (const body of [
      {},
      { code: 'AB1' },
      { name: 'No code' },
      { code: 'A', name: 'short' },
      { code: 'A'.repeat(17), name: 'long' },
      { code: '-AB', name: 'x' },
      { code: 'A B', name: 'x' },
      { code: 'AB\n', name: 'x' },
      { code: 12, name: 'x' },
      { code: 'ZZ1', name: '' },
      { code: 'ZZ2', name: 'x'.repeat(101) },
      { code: 'ZZ3', name: 'a\u0000b' },
      { code: 'ZZ4', name: 'x', status: 'archived' },
      { code: 'ZZ5', name: 'x', id: randomUUID() },
    ]) {
      const reply = await create(owner, body);
      expect({ body, status: reply.status, code: reply.body?.code }).toEqual({
        body,
        status: 400,
        code: 'validation_failed',
      });
    }
    expect(await branchCount()).toBe(before);
  });

  it('renames: 200, version up, the code and status stay', async () => {
    const id = await mkBranch();
    const row = await branchRow(id);
    const reply = await patch(orgManager, id, { version: 1, name: 'Renamed' });
    expect(reply.status).toBe(200);
    expectContract('Branch', reply.body);
    expect(reply.body).toEqual({
      id,
      code: row?.code,
      name: 'Renamed',
      status: 'active',
      version: 2,
    });
  });

  it('the code cannot be changed, and status cannot be set, through PATCH', async () => {
    const id = await mkBranch();
    const before = await branchRow(id);
    for (const extra of [{ code: 'NEWCODE' }, { status: 'archived' }]) {
      problem(await patch(owner, id, { version: 1, ...extra }), 400, 'validation_failed');
    }
    expect(await branchRow(id)).toEqual(before);
  });
});

// ============================================================================ archive

describe('criterion: branches are archived, never deleted', () => {
  it('archives: 200, contract body, status archived, the row stays and is still listed', async () => {
    const id = await mkBranch();
    const reply = await archive(orgManager, id, { version: 1, reason: 'Lease ended' });
    expect(reply.status).toBe(200);
    noStore(reply);
    expectContract('Branch', reply.body);
    expect(reply.body).toMatchObject({ id, status: 'archived', version: 2 });
    expect(await branchRow(id)).toMatchObject({ status: 'archived', version: 2 });
    expect((await getBranch(orgViewer, id)).body.status).toBe('archived');
    expect(await listAll(orgViewer, 200, '&status=archived')).toContain(id);
    expect(await listAll(orgViewer, 200, '&status=active')).not.toContain(id);
  });

  it('there is no delete: DELETE answers 404 or 405 and the row stays', async () => {
    const id = await mkBranch();
    const reply = await call('DELETE', `/branches/${id}?version=1`, { as: owner });
    expect([404, 405]).toContain(reply.status);
    expect(await branchRow(id)).toBeDefined();
  });

  it('archiving an already archived branch changes nothing and is not a server error', async () => {
    const id = await mkBranch();
    expect((await archive(owner, id, { version: 1 })).status).toBe(200);
    const reply = await archive(owner, id, { version: 2 });
    expect(reply.status).toBeLessThan(500);
    expect(await branchRow(id)).toMatchObject({ status: 'archived' });
    expect(await auditFor(id, 'branch.archived')).toHaveLength(1);
  });

  it('refuses bad archive bodies with 400 and archives nothing', async () => {
    const id = await mkBranch();
    for (const body of [
      {},
      { reason: 'x' },
      { version: '1' },
      { version: 1, reason: '' },
      { version: 1, reason: 'x'.repeat(501) },
      { version: 1, reason: null },
      { version: 1, force: true },
    ]) {
      const reply = await archive(owner, id, body);
      expect({ body, status: reply.status }).toEqual({ body, status: 400 });
    }
    expect((await branchRow(id))?.status).toBe('active');
  });
});

describe('the last active branch cannot be archived', () => {
  /** Leaves exactly `n` active branches and returns them. */
  async function onlyActive(n: number): Promise<string[]> {
    await q(`UPDATE branches SET status = 'archived', version = version + 1
             WHERE status = 'active'`);
    const made: string[] = [];
    for (let i = 0; i < n; i++) made.push(await mkBranch());
    return made;
  }

  it('409 last_branch_required; archived branches do not count', async () => {
    const [only] = (await onlyActive(1)) as [string];
    await mkBranch('archived');
    problem(await archive(owner, only, { version: 1 }), 409, 'last_branch_required');
    expect(await branchRow(only)).toMatchObject({ status: 'active', version: 1 });
    expect(await auditFor(only)).toEqual([]);
  });

  it('rule-11 two concurrent archives of the last two branches: one 200, one 409, one stays', async () => {
    for (let round = 0; round < 15; round++) {
      const [x, y] = (await onlyActive(2)) as [string, string];
      const replies = await Promise.all([
        archive(owner, x, { version: 1 }),
        archive(orgManager, y, { version: 1 }),
      ]);
      expect({ round, statuses: replies.map((r) => r.status).sort() }).toEqual({
        round,
        statuses: [200, 409],
      });
      expect(replies.find((r) => r.status === 409)?.body.code).toBe('last_branch_required');
      expect(await activeCount()).toBe(1);
    }
  });

  it('rule-11 many branches archived at once: exactly one is left', async () => {
    const made = await onlyActive(6);
    const replies = await Promise.all(made.map((id) => archive(owner, id, { version: 1 })));
    expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 409]);
    expect(await activeCount()).toBe(1);
  });
});

// ============================================================================ archived assignments

describe('assignments of an archived branch grant nothing, and new ones are refused', () => {
  const KEYS = ['branches.view', 'branches.manage', 'operators.view'];

  it('the holder loses every permission held only there; the assignment row stays', async () => {
    const gone = await mkBranch();
    await mkBranch();
    const holder = await mkWith('gone', KEYS, gone);
    expect((await getBranch(holder, gone)).status).toBe(200);
    expect((await archive(owner, gone, { version: 1 })).status).toBe(200);

    problem(await list(holder), 403, 'forbidden');
    problem(await call('GET', '/operators', { as: holder }), 403, 'forbidden');
    for (const reply of [
      await getBranch(holder, gone),
      await patch(holder, gone, { version: 2, name: 'Still mine' }),
    ]) {
      expect([403, 404]).toContain(reply.status);
    }
    expect((await branchRow(gone))?.version).toBe(2);
    expect(await assignedBranches(holder)).toEqual([gone]);

    expect((await currentOperator(holder)).permissions).toEqual([]);
  });

  it('a permission on a live branch survives; the archived branch is out of the list and is 404', async () => {
    const live = await mkBranch();
    const gone = await mkBranch();
    const holder = await mkWith('half', ['branches.view'], live);
    await assign(holder, await mkSet('halfgone', KEYS), gone);
    await archiveInDb(gone);
    expect(ids(await list(holder))).toEqual([live]);
    problem(await getBranch(holder, gone), 404, 'not_found');
    // branches.manage and operators.view were held only on the archived branch.
    problem(await patch(holder, live, { version: 1, name: 'x' }), 403, 'forbidden');
    problem(await call('GET', '/operators', { as: holder }), 403, 'forbidden');
    const me = await currentOperator(holder);
    expect(me.permissions).toEqual([
      { permission: 'branches.view', allBranches: false, branchIds: [live] },
    ]);
  });

  it('a new assignment on an archived branch: 400 validation_failed, nothing stored', async () => {
    const gone = await mkBranch('archived');
    const set = await mkSet('newgone', ['hosts.view']);
    const target = await mkOperator(name('tgt'));
    const v = await operatorVersion(target);
    problem(
      await putAssignments(owner, target, v, [{ permissionSetId: set, branchId: gone }]),
      400,
      'validation_failed',
    );
    expect(await assignedBranches(target)).toEqual([]);
    expect(await operatorVersion(target)).toBe(v);
  });

  it('an operator who holds an archived assignment can still be cleaned up by an owner', async () => {
    const gone = await mkBranch();
    const set = await mkSet('stale', ['hosts.view']);
    const target = await mkOperator(name('stuck'));
    await assign(target, set, gone);
    await archiveInDb(gone);
    const reply = await putAssignments(owner, target, await operatorVersion(target), []);
    expect({ status: reply.status, code: reply.body?.code }).toEqual({
      status: 200,
      code: undefined,
    });
    expect(await assignedBranches(target)).toEqual([]);
  });
});

describe('rule-11 an assignment racing an archive ends in one of the two serial orders', () => {
  async function scene() {
    const branch = await mkBranch();
    await mkBranch();
    const set = await mkSet('race', ['hosts.view']);
    const target = await mkOperator(name('racer'));
    const v = await operatorVersion(target);
    return {
      branch,
      target,
      assignIt: () =>
        putAssignments(owner, target, v, [{ permissionSetId: set, branchId: branch }]),
      archiveIt: () => archive(orgManager, branch, { version: 1 }),
    };
  }

  it('unordered, many rounds: the archive succeeds; the assignment is stored only if it answered 200', async () => {
    for (let round = 0; round < 20; round++) {
      const s = await scene();
      const [put, arch] = await Promise.all([s.assignIt(), s.archiveIt()]);
      expect(arch.status).toBe(200);
      expect([200, 400]).toContain(put.status);
      expect(await assignedBranches(s.target)).toEqual(put.status === 200 ? [s.branch] : []);
      expect((await branchRow(s.branch))?.status).toBe('archived');
    }
  });

  it('queued assignment first, then archive: both 200, the assignment stays on the archived branch', async () => {
    const s = await scene();
    const [put, arch] = await inOrder(s.assignIt, s.archiveIt);
    expect({ put: put.status, archive: arch.status }).toEqual({ put: 200, archive: 200 });
    expect(await assignedBranches(s.target)).toEqual([s.branch]);
    expect((await branchRow(s.branch))?.status).toBe('archived');
  });

  it('queued archive first, then assignment: the assignment is 400 validation_failed, nothing stored', async () => {
    const s = await scene();
    const [arch, put] = await inOrder(s.archiveIt, s.assignIt);
    expect(arch.status).toBe(200);
    problem(put, 400, 'validation_failed');
    expect(await assignedBranches(s.target)).toEqual([]);
    expect((await branchRow(s.branch))?.status).toBe('archived');
  });

  it('rule-11 a rename racing an archive of the same version: one wins, the other is stale', async () => {
    for (let round = 0; round < 10; round++) {
      const branch = await mkBranch();
      await mkBranch();
      const [ren, arch] = await Promise.all([
        patch(owner, branch, { version: 1, name: 'Renamed' }),
        archive(owner, branch, { version: 1 }),
      ]);
      expect([ren.status, arch.status].sort()).toEqual([200, 409]);
      expect([ren, arch].find((r) => r.status === 409)?.body.code).toBe('stale_version');
      expect((await branchRow(branch))?.version).toBe(2);
    }
  });
});

// ============================================================================ versions

describe('rule-11 stale versions and concurrent edits', () => {
  it('409 stale_version on PATCH /organization for an old or future version', async () => {
    const v = await orgVersion();
    expect((await patchOrg(owner, { version: v, name: 'Fresh' })).status).toBe(200);
    const before = await orgRow();
    const audits = await changeAuditCount();
    for (const stale of [v, v + 5]) {
      problem(await patchOrg(owner, { version: stale, name: 'Late' }), 409, 'stale_version');
    }
    expect(await orgRow()).toEqual(before);
    expect(await changeAuditCount()).toBe(audits);
  });

  it('409 stale_version on PATCH and archive of a branch', async () => {
    const id = await mkBranch();
    expect((await patch(owner, id, { version: 1, name: 'Fresh' })).status).toBe(200);
    const before = await branchRow(id);
    for (const stale of [1, 9]) {
      problem(await patch(owner, id, { version: stale, name: 'Late' }), 409, 'stale_version');
      problem(await archive(owner, id, { version: stale }), 409, 'stale_version');
    }
    expect(await branchRow(id)).toEqual(before);
    expect(await auditFor(id)).toHaveLength(1);
  });

  it('two edits of the organization at the same moment: one 200, one 409', async () => {
    for (let round = 0; round < 8; round++) {
      const v = await orgVersion();
      const replies = await Promise.all([
        patchOrg(owner, { version: v, name: name('Web edit ') }),
        patchOrg(orgManager, { version: v, name: name('Mobile edit ') }),
      ]);
      expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await orgVersion()).toBe(v + 1);
    }
  });

  it('two renames of one branch at the same moment: one 200, one 409', async () => {
    for (let round = 0; round < 8; round++) {
      const id = await mkBranch();
      const replies = await Promise.all([
        patch(owner, id, { version: 1, name: 'Web' }),
        patch(orgManager, id, { version: 1, name: 'Mobile' }),
      ]);
      expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await branchRow(id))?.version).toBe(2);
      expect(await auditFor(id, 'branch.updated')).toHaveLength(1);
    }
  });
});

// ============================================================================ idempotency

describe('rule-11 double submit acts once (create and archive)', () => {
  it('create and archive need an Idempotency-Key in the right form', async () => {
    const c = code();
    const id = await mkBranch();
    problem(
      await create(owner, { code: c, name: 'x' }, { key: null }),
      400,
      'idempotency_key_missing',
    );
    problem(
      await archive(owner, id, { version: 1 }, { key: null }),
      400,
      'idempotency_key_missing',
    );
    for (const key of ['not-a-uuid', randomUUID().toUpperCase()]) {
      expect((await create(owner, { code: c, name: 'x' }, { key })).status).toBe(400);
      expect((await archive(owner, id, { version: 1 }, { key })).status).toBe(400);
    }
    expect(await byCode(c)).toEqual([]);
    expect((await branchRow(id))?.status).toBe('active');
  });

  it('a repeated create returns the first response and creates once, even after a later change', async () => {
    const key = randomUUID();
    const body = { code: code(), name: 'Once' };
    const first = await create(orgManager, body, { key });
    expect((await patch(owner, first.body.id, { version: 1, name: 'Later' })).status).toBe(200);
    const again = await create(orgManager, body, { key });
    expect([first.status, again.status]).toEqual([201, 201]);
    expect(again.body).toEqual(first.body);
    expect(await byCode(body.code)).toHaveLength(1);
    expect(await auditFor(first.body.id, 'branch.created')).toHaveLength(1);
  });

  it('a repeated archive returns the first response and archives once (not stale_version)', async () => {
    const id = await mkBranch();
    const key = randomUUID();
    const body = { version: 1, reason: 'Closed' };
    const first = await archive(orgManager, id, body, { key });
    const again = await archive(orgManager, id, body, { key });
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(again.body).toEqual(first.body);
    expect((await branchRow(id))?.version).toBe(2);
    expect(await auditFor(id, 'branch.archived')).toHaveLength(1);
  });

  it('a double tap (same key, same moment) creates once', async () => {
    for (let round = 0; round < 8; round++) {
      const key = randomUUID();
      const body = { code: code(), name: 'Tap' };
      const replies = await Promise.all([
        create(owner, body, { key }),
        create(owner, body, { key }),
      ]);
      expect(replies.map((r) => r.status)).toEqual([201, 201]);
      expect(replies[0]?.body.id).toBe(replies[1]?.body.id);
      expect(await byCode(body.code)).toHaveLength(1);
      expect(await auditFor(replies[0]?.body.id, 'branch.created')).toHaveLength(1);
    }
  });

  it('a double tap (same key, same moment) archives once', async () => {
    for (let round = 0; round < 8; round++) {
      const id = await mkBranch();
      await mkBranch();
      const key = randomUUID();
      const replies = await Promise.all([
        archive(owner, id, { version: 1 }, { key }),
        archive(owner, id, { version: 1 }, { key }),
      ]);
      expect(replies.map((r) => r.status)).toEqual([200, 200]);
      expect(replies[0]?.body).toEqual(replies[1]?.body);
      expect((await branchRow(id))?.version).toBe(2);
      expect(await auditFor(id, 'branch.archived')).toHaveLength(1);
    }
  });

  it('422 idempotency_key_reused for the same key with another body', async () => {
    const key = randomUUID();
    expect((await create(owner, { code: code(), name: 'A' }, { key })).status).toBe(201);
    const other = { code: code(), name: 'B' };
    problem(await create(owner, other, { key }), 422, 'idempotency_key_reused');
    expect(await byCode(other.code)).toEqual([]);

    const id = await mkBranch();
    const archiveKey = randomUUID();
    expect((await archive(owner, id, { version: 1 }, { key: archiveKey })).status).toBe(200);
    problem(
      await archive(owner, id, { version: 1, reason: 'other' }, { key: archiveKey }),
      422,
      'idempotency_key_reused',
    );
  });

  it('the same key on another branch is a new request (the branch id is in the scope): 200', async () => {
    const x = await mkBranch();
    const y = await mkBranch();
    const key = randomUUID();
    expect((await archive(owner, x, { version: 1 }, { key })).body.id).toBe(x);
    const reply = await archive(owner, y, { version: 1 }, { key });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body).toMatchObject({ id: y, status: 'archived', version: 2 });
    expect((await branchRow(y))?.status).toBe('archived');
    expect(await auditFor(y, 'branch.archived')).toHaveLength(1);
  });

  it('a stored response is not replayed to a caller who has lost the permission', async () => {
    const caller = await mkWith('replay', ['branches.manage']);
    const createKey = randomUUID();
    const archiveKey = randomUUID();
    const body = { code: code(), name: 'Replay' };
    const made = await create(caller, body, { key: createKey });
    expect(made.status).toBe(201);
    expect((await archive(caller, made.body.id, { version: 1 }, { key: archiveKey })).status).toBe(
      200,
    );
    await q('DELETE FROM operator_assignments WHERE operator_id = $1', [caller]);
    problem(await create(caller, body, { key: createKey }), 403, 'forbidden');
    problem(
      await archive(caller, made.body.id, { version: 1 }, { key: archiveKey }),
      403,
      'forbidden',
    );
  });
});

// ============================================================================ audit

describe('criterion / rule-10 every change is audited', () => {
  const expectWho = (
    entry: Record<string, unknown> | undefined,
    who: string,
    entityId: string,
    appName = 'manager_web',
  ) => {
    expect(entry).toMatchObject({
      actor_type: 'operator',
      actor_id: who,
      entity_id: entityId,
      app: appName,
    });
    expect(Math.abs(Date.now() - (entry?.occurred_at as Date).getTime())).toBeLessThan(60_000);
  };

  it('rule-10 organization.updated holds the old and the new values', async () => {
    await patchOrg(owner, {
      version: await orgVersion(),
      name: 'Old Org Name',
      timeZone: 'Asia/Manila',
      defaultLocale: 'en',
    });
    const before = (await auditFor(organizationId)).length;
    const reply = await patchOrg(orgManager, {
      version: await orgVersion(),
      name: 'New Org Name',
      timeZone: 'Europe/London',
      defaultLocale: 'fil',
    });
    expect(reply.status).toBe(200);
    const rows = await auditFor(organizationId, 'organization.updated');
    expect((await auditFor(organizationId)).length).toBe(before + 1);
    const entry = rows.at(-1);
    expectWho(entry, orgManager, organizationId);
    expect(entry?.entity_type).toBe('organization');
    expect(entry?.changes).toMatchObject({
      name: { old: 'Old Org Name', new: 'New Org Name' },
      timeZone: { old: 'Asia/Manila', new: 'Europe/London' },
      defaultLocale: { old: 'en', new: 'fil' },
    });
  });

  it('rule-10 create, rename and archive each write one row with actor, app, branch and values', async () => {
    const c = code();
    const made = await create(
      orgManager,
      { code: c, name: 'Audit One' },
      { app: 'manager_mobile' },
    );
    const id = made.body.id as string;
    expect((await patch(orgManager, id, { version: 1, name: 'Audit Two' })).status).toBe(200);
    expect((await archive(orgManager, id, { version: 2, reason: 'Lease ended' })).status).toBe(200);
    const rows = await auditFor(id);
    expect(rows.map((r) => r.action)).toEqual([
      'branch.created',
      'branch.updated',
      'branch.archived',
    ]);
    const [created, updated, archived] = rows;
    expectWho(created, orgManager, id, 'manager_mobile');
    expectWho(updated, orgManager, id);
    expectWho(archived, orgManager, id);
    for (const entry of rows) {
      expect(entry.entity_type).toBe('branch');
      expect(entry.branch_id).toBe(id);
    }
    expect(JSON.stringify(created?.changes)).toContain(c);
    expect(JSON.stringify(created?.changes)).toContain('Audit One');
    expect(updated?.changes).toMatchObject({ name: { old: 'Audit One', new: 'Audit Two' } });
    expect(JSON.stringify(archived?.changes)).toContain('archived');
    expect(archived?.reason).toBe('Lease ended');
  });

  it('rule-10 if the audit row cannot be written, the change does not happen', async () => {
    const id = await mkBranch();
    const branch = await branchRow(id);
    const org = await orgRow();
    const c = code();
    await q(`CREATE FUNCTION test_refuse_audit() RETURNS trigger LANGUAGE plpgsql AS
             $f$ BEGIN RAISE EXCEPTION 'audit refused by test'; END $f$`);
    await q(`CREATE TRIGGER test_refuse_audit BEFORE INSERT ON audit_log FOR EACH ROW
             WHEN (NEW.action LIKE 'branch.%' OR NEW.action LIKE 'organization.%')
             EXECUTE FUNCTION test_refuse_audit()`);
    try {
      const key = randomUUID();
      expect((await patchOrg(owner, { version: org.version, name: 'No audit' })).status).toBe(500);
      expect((await create(owner, { code: c, name: 'x' }, { key })).status).toBe(500);
      expect((await patch(owner, id, { version: 1, name: 'No audit' })).status).toBe(500);
      expect((await archive(owner, id, { version: 1 })).status).toBe(500);
      expect(await orgRow()).toEqual(org);
      expect(await branchRow(id)).toEqual(branch);
      expect(await byCode(c)).toEqual([]);
      expect(await q('SELECT 1 FROM idempotency_keys WHERE key = $1', [key])).toEqual([]);
    } finally {
      await q('DROP TRIGGER test_refuse_audit ON audit_log');
      await q('DROP FUNCTION test_refuse_audit()');
    }
  });
});

// ============================================================================ never 500

describe('an input the contract allows never gives a server error', () => {
  const texts: [string, string][] = [
    ['spaces only', '   '],
    ['SQL text', "Robert'); DROP TABLE branches;--"],
    ['the word password', 'Password reset desk'],
    ['looks like a token', 'token=abc123'],
    ['looks like a bearer header', 'Bearer abcdefghijklmnopqrstuvwxyz0123456789'],
    ['looks like a JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'],
    ['looks like a password hash', '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA'],
    ['lone high surrogate', 'a\ud800b'],
    ['lone low surrogate', 'a\udfffb'],
    ['non-character', 'a\uffffb'],
    ['zero width and BOM', 'a\u200b\ufeffb'],
    ['line separator', 'a\u2028b'],
    ['100 astral characters', '\u{1F3AE}'.repeat(100)],
    ['100 combining marks', 'e\u0301'.repeat(50)],
  ];

  it.each(texts)('branch and organization names: %s', async (_label, text) => {
    const made = await create(owner, { code: code(), name: text });
    expect({ on: 'create', status: made.status < 500 ? 'ok' : made.status }).toEqual({
      on: 'create',
      status: 'ok',
    });
    const id = await mkBranch();
    const renamed = await patch(owner, id, { version: 1, name: text });
    expect({ on: 'rename', status: renamed.status < 500 ? 'ok' : renamed.status }).toEqual({
      on: 'rename',
      status: 'ok',
    });
    const org = await patchOrg(owner, { version: await orgVersion(), name: text });
    expect({ on: 'organization', status: org.status < 500 ? 'ok' : org.status }).toEqual({
      on: 'organization',
      status: 'ok',
    });
  });

  it('a name of 100 characters outside the BMP is within the contract length and is accepted', async () => {
    const text = '\u{1F3AE}'.repeat(100);
    const reply = await create(owner, { code: code(), name: text });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    expect(reply.body.name).toBe(text);
  });

  // ArchiveBranchRequest.reason has no pattern: every one of these is valid for the schema.
  it.each([
    ...texts,
    ['NUL', 'a\u0000b'],
    ['control characters', 'line one\nline two\t\u0007'],
    ['bidirectional override', 'a\u202eb'],
    ['500 characters', 'r'.repeat(500)],
    ['500 astral characters', '\u{1F3AE}'.repeat(500)],
  ] as [string, string][])('archive reason: %s', async (_label, reason) => {
    const id = await mkBranch();
    await mkBranch();
    const reply = await archive(owner, id, { version: 1, reason });
    expect(reply.status, `status ${reply.status} ${JSON.stringify(reply.body?.code)}`).toBeLessThan(
      500,
    );
  });

  it('a version at the int32 limit is 409 stale_version', async () => {
    const id = await mkBranch();
    const version = 2147483647;
    problem(await patch(owner, id, { version, name: 'x' }), 409, 'stale_version');
    problem(await archive(owner, id, { version }), 409, 'stale_version');
    problem(await patchOrg(owner, { version, name: 'x' }), 409, 'stale_version');
  });

  it('a request with only the version is not a server error', async () => {
    const id = await mkBranch();
    expect((await patch(owner, id, { version: 1 })).status).toBeLessThan(500);
    expect((await patchOrg(owner, { version: await orgVersion() })).status).toBeLessThan(500);
  });

  it('broken JSON, a wrong content type and a huge body are client errors', async () => {
    const id = await mkBranch();
    for (const [method, path] of [
      ['PATCH', '/organization'],
      ['POST', '/branches'],
      ['PATCH', `/branches/${id}`],
      ['POST', `/branches/${id}/archive`],
    ] as const) {
      for (const options of [
        { raw: '{"version":' },
        { raw: 'null' },
        { raw: '"text"' },
        { raw: 'version=1', contentType: 'application/x-www-form-urlencoded' },
        { raw: JSON.stringify({ version: 1, name: 'x'.repeat(2_000_000) }) },
        {},
      ]) {
        const reply = await call(method, path, { as: owner, ...options });
        expect({ method, path, ok: reply.status >= 400 && reply.status < 500 }).toEqual({
          method,
          path,
          ok: true,
        });
      }
    }
  });
});

// ============================================================================ P1-37

describe('P1-37: token refresh ignores mobile.use held only on archived branches, as login does', () => {
  async function mobileUser(label: string): Promise<{ id: string; username: string }> {
    const username = name(label);
    const id = await mkOperator(username);
    await q('UPDATE operators SET password_hash = $2 WHERE id = $1', [id, passwordHash]);
    return { id, username };
  }
  const mobileLogin = (username: string) =>
    call('POST', '/auth/mobile/login', { key: null, body: { username, password: PASSWORD } });
  const refresh = (refreshToken: string) =>
    call('POST', '/auth/mobile/refresh', { key: null, body: { refreshToken } });

  it('archived through the API after sign-in: refresh is 401 refresh_token_invalid and gives no token; login is 403', async () => {
    const gone = await mkBranch();
    await mkBranch();
    const user = await mobileUser('mob');
    await assign(user.id, await mkSet('mob', ['mobile.use']), gone);
    const session = await mobileLogin(user.username);
    expect(session.status).toBe(200);
    const first = await refresh(session.body.refreshToken);
    expect(first.status).toBe(200);

    expect((await archive(owner, gone, { version: 1 })).status).toBe(200);

    const after = await refresh(first.body.refreshToken);
    problem(after, 401, 'refresh_token_invalid');
    expect(JSON.stringify(after.body)).not.toMatch(/accessToken|refreshToken"/);
    problem(await mobileLogin(user.username), 403, 'forbidden');
  });

  it('a stored session of an operator whose only mobile.use is on an archived branch is refused', async () => {
    const gone = await mkBranch('archived');
    const live = await mkBranch();
    const user = await mobileUser('mobold');
    await assign(user.id, await mkSet('mobold', ['mobile.use']), gone);
    // Another permission on a live branch does not help: it is not mobile.use.
    await assign(user.id, await mkSet('mobother', ['hosts.view']), live);
    const token = randomBytes(32).toString('base64url');
    await mkSession(user.id, 'manager_mobile', token);
    problem(await refresh(token), 401, 'refresh_token_invalid');
  });

  it.each(['another live branch', 'all branches'])(
    'control: mobile.use also held on %s still refreshes after the archive',
    async (where) => {
      const gone = await mkBranch();
      const live = await mkBranch();
      const user = await mobileUser('mobkeep');
      await assign(user.id, await mkSet('keep1', ['mobile.use']), gone);
      await assign(
        user.id,
        await mkSet('keep2', ['mobile.use']),
        where === 'all branches' ? null : live,
      );
      const session = await mobileLogin(user.username);
      expect((await archive(owner, gone, { version: 1 })).status).toBe(200);
      const after = await refresh(session.body.refreshToken);
      expect(after.status).toBe(200);
      expectContract('MobileRefreshResponse', after.body);
    },
  );
});

// ============================================================================ archive and sessions

async function mobileCapable(label: string): Promise<{ id: string; username: string }> {
  const username = name(label);
  const id = await mkOperator(username);
  await q('UPDATE operators SET password_hash = $2 WHERE id = $1', [id, passwordHash]);
  return { id, username };
}
const signInMobile = (username: string) =>
  call('POST', '/auth/mobile/login', { key: null, body: { username, password: PASSWORD } });
const refreshMobile = (refreshToken: string) =>
  call('POST', '/auth/mobile/refresh', { key: null, body: { refreshToken } });
/** Any signed-in operator may call this: 200 while the token is usable, 401 once it is not. */
const ownSessions = (bearer: string) => call('GET', '/auth/sessions', { bearer });
const mobileSessions = (operatorId: string) =>
  q(
    `SELECT id, revoked_at IS NOT NULL AS revoked, revoked_reason AS reason FROM operator_sessions
     WHERE operator_id = $1 AND app = 'manager_mobile'`,
    [operatorId],
  );

describe('the caller is also assigned to the branch they archive', () => {
  async function scene(mobileElsewhere: boolean) {
    const target = await mkBranch();
    const other = await mkBranch();
    const caller = await mobileCapable('selfarch');
    await assign(caller.id, await mkSet('selfmanage', ['branches.view', 'branches.manage']));
    await assign(caller.id, await mkSet('selfmobile', ['mobile.use']), target);
    if (mobileElsewhere) await assign(caller.id, await mkSet('selfkeep', ['mobile.use']), other);
    const mobile = await signInMobile(caller.username);
    expect(mobile.status).toBe(200);
    const oldWeb = await tokenFor(caller.id, 'manager_web');
    const oldMobile = mobile.body.accessToken as string;
    expect((await ownSessions(oldWeb)).status).toBe(200);
    expect((await ownSessions(oldMobile)).status).toBe(200);
    const webSession = callerSessions.get(`${caller.id}:manager_web`) as string;
    const key = randomUUID();
    const body = { version: 1, reason: 'Closing my own site' };
    const first = await call('POST', `/branches/${target}/archive`, { bearer: oldWeb, key, body });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const retry = (bearer: string) =>
      call('POST', `/branches/${target}/archive`, { bearer, key, body });
    return { target, caller, mobile, oldWeb, oldMobile, webSession, first, retry };
  }

  it('the old access tokens get 401, the mobile session ends, and a retry with a new token returns the first response', async () => {
    const s = await scene(false);
    for (const old of [s.oldWeb, s.oldMobile]) {
      problem(await ownSessions(old), 401, 'unauthenticated');
    }
    // A retry with the old token is refused like any other call.
    problem(await s.retry(s.oldWeb), 401, 'unauthenticated');

    expect(await mobileSessions(s.caller.id)).toMatchObject([
      { revoked: true, reason: 'permission_revoked' },
    ]);
    problem(await refreshMobile(s.mobile.body.refreshToken), 401, 'refresh_token_invalid');

    // The web session lives on: the next token of the same session works.
    expect(
      await q('SELECT revoked_at FROM operator_sessions WHERE id = $1', [s.webSession]),
    ).toEqual([{ revoked_at: null }]);
    const fresh = await tokenFor(s.caller.id, 'manager_web');
    expect(callerSessions.get(`${s.caller.id}:manager_web`)).toBe(s.webSession);
    const again = await s.retry(fresh);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toEqual(s.first.body);
    expect((await branchRow(s.target))?.version).toBe(2);
    const audit = await auditFor(s.target, 'branch.archived');
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0]?.changes)).toContain('holderIds');
    expect(JSON.stringify(audit[0]?.changes)).toContain(s.caller.id);
  });

  it('mobile.use held elsewhere keeps the mobile session: its refresh gives a token that replays the first response', async () => {
    const s = await scene(true);
    problem(await ownSessions(s.oldWeb), 401, 'unauthenticated');
    problem(await ownSessions(s.oldMobile), 401, 'unauthenticated');
    expect(await mobileSessions(s.caller.id)).toMatchObject([{ revoked: false, reason: null }]);
    const refreshed = await refreshMobile(s.mobile.body.refreshToken);
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    const again = await s.retry(refreshed.body.accessToken as string);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body).toEqual(s.first.body);
    expect(await auditFor(s.target, 'branch.archived')).toHaveLength(1);
  });
});

describe('rule-11 a mobile sign-in or refresh at the same moment as the archive', () => {
  const ROUNDS = 24;
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function scene() {
    const target = await mkBranch();
    await mkBranch();
    const user = await mobileCapable('mobrace');
    await assign(user.id, await mkSet('mobrace', ['mobile.use']), target);
    // Signed before the race: making a token takes several database connections, which would
    // otherwise hold the archive back until the other request had finished.
    const bearer = await tokenFor(owner, 'manager_web');
    const archiveIt = () =>
      call('POST', `/branches/${target}/archive`, {
        bearer,
        key: randomUUID(),
        body: { version: 1 },
      });
    return { target, user, archiveIt };
  }

  /** Sends both requests, `first` ahead by `delay` milliseconds. */
  async function staggered(
    first: () => Promise<Reply>,
    second: () => Promise<Reply>,
    delay: number,
  ): Promise<[Reply, Reply]> {
    const a = first();
    await pause(delay);
    return Promise.all([a, second()]);
  }

  /** Nothing the operator got, before or during the race, may still work. */
  async function expectShutOut(operatorId: string, replies: Reply[]) {
    const live = (await mobileSessions(operatorId)).filter((r) => r.revoked !== true);
    expect(live, 'live mobile sessions').toEqual([]);
    for (const reply of replies.filter((r) => r.status === 200)) {
      problem(await ownSessions(reply.body.accessToken as string), 401, 'unauthenticated');
      problem(await refreshMobile(reply.body.refreshToken as string), 401, 'refresh_token_invalid');
    }
  }

  it('login against archive leaves no live mobile session and no usable access token', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const s = await scene();
      // The stagger moves the two requests across each other, password hashing included.
      const signIn = () => signInMobile(s.user.username);
      let login: Reply;
      let arch: Reply;
      if (round % 4 === 3) [arch, login] = await staggered(s.archiveIt, signIn, round % 8);
      else [login, arch] = await staggered(signIn, s.archiveIt, round * 3);
      expect(arch.status).toBe(200);
      expect([200, 403]).toContain(login.status);
      await expectShutOut(s.user.id, [login]);
    }
  });

  it('refresh against archive leaves no live mobile session and no usable access token', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const s = await scene();
      const session = await signInMobile(s.user.username);
      expect(session.status).toBe(200);
      const delay = Math.floor(round / 2);
      const refreshIt = () => refreshMobile(session.body.refreshToken);
      let refreshed: Reply;
      let arch: Reply;
      // Every other round the archive goes out first.
      if (round % 2 === 0) [refreshed, arch] = await staggered(refreshIt, s.archiveIt, delay);
      else [arch, refreshed] = await staggered(s.archiveIt, refreshIt, delay * 4);
      expect(arch.status).toBe(200);
      expect([200, 401]).toContain(refreshed.status);
      await expectShutOut(s.user.id, [session, refreshed]);
    }
  });
});
