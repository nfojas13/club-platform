/* eslint-disable @typescript-eslint/no-unsafe-member-access -- HTTP response bodies and the contract document are JSON of unknown shape; each test checks the fields it needs. */
import { randomBytes, randomUUID } from 'node:crypto';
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
  AuthModule,
  PasswordHasher,
  loadAuthConfig,
} from '../../src/modules/auth/index.js';
import { OperatorsModule } from '../../src/modules/operators/index.js';
import { OrganizationModule } from '../../src/modules/organization/index.js';
import { addressOf, captureLogger, validEnv, type LogCapture } from '../helpers.js';
import { Sandbox, rowsOf } from './sandbox.js';

/**
 * P1-37 acceptance, written from the spec (PLAN P1-15 and P1-37, rule 10, the contract operation
 * `unlockOperatorLogin`, ADR 0017 "Unlocking a login"):
 *  (a) the owner can unlock a locked login through an endpoint;
 *  (b) every error code the server sends is in the contract, with English and Filipino messages (the
 *      messages are tested in ui-shared).
 * Everything goes over real HTTP against real PostgreSQL: sign-in, lock, unlock. The client address
 * is chosen per request with X-Forwarded-For (TRUST_PROXY=1).
 */

const contract = JSON.parse(
  fs.readFileSync(
    new URL('../../../../packages/contracts/generated/openapi.json', import.meta.url),
    'utf8',
  ),
) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON document
const KNOWN = contract.components.schemas.KnownProblemCode.enum as string[];
const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
addFormats.default(ajv);
ajv.addVocabulary(Object.keys(contract));
ajv.addSchema(contract, 'api');

const operation = (operationId: string) => {
  for (const item of Object.values(contract.paths as Record<string, Record<string, unknown>>)) {
    for (const op of Object.values(item) as { operationId?: string; responses: object }[]) {
      if (op.operationId === operationId) return op;
    }
  }
  throw new Error(`no operation ${operationId} in the contract`);
};

const authEnv = {
  AUTH_JWT_SIGNING_KEY: 'Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa',
  AUTH_IDENTIFIER_HMAC_KEY: 'Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb',
  AUTH_ARGON2_MEMORY_KIB: '19456',
  AUTH_ARGON2_TIME_COST: '2',
  TRUST_PROXY: '1',
};
const idempotencyKeyBytes = randomBytes(32).toString('base64');
const PASSWORD = 'correct horse battery staple';
const WRONG = 'not the password at all';
const REASON = 'Called the front desk';
const SECRET = 'Zx9-Canary-77413';

let sandbox: Sandbox;
let asSuper: <T>(work: (c: Client) => Promise<T>) => Promise<T>;
const q = (text: string, values: unknown[] = []) => asSuper((c) => rowsOf(c, text, values));

interface Running {
  readonly app: INestApplication;
  readonly base: string;
  readonly capture: LogCapture;
  readonly sleeps: number[];
}
const running: Running[] = [];

async function startApp(env: Record<string, string> = {}): Promise<Running> {
  const { capture, logger } = captureLogger();
  const sleeps: number[] = [];
  const app = await createApiApp(
    loadConfig({
      ...validEnv,
      DATABASE_URL: sandbox.appUrl(),
      NODE_ENV: 'test',
      LOG_LEVEL: 'debug',
      IDEMPOTENCY_HMAC_KEY: idempotencyKeyBytes,
      ...env,
    }),
    logger,
    [
      DatabaseModule.register(),
      AuditModule.register(),
      AuthModule.register({
        config: loadAuthConfig({ ...authEnv, ...env }),
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      }),
      OperatorsModule.register(),
      OrganizationModule.register(),
    ],
    { principalSource: AccessTokenPrincipalSource },
  );
  await app.listen(0, '127.0.0.1');
  const started = {
    app,
    base: `http://127.0.0.1:${addressOf(app).port}/api/v1`,
    capture,
    sleeps,
  };
  running.push(started);
  return started;
}

// ------------------------------------------------------------------------------------ HTTP

interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly body: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- checked per test
}

interface CallOptions {
  token?: string | undefined;
  body?: unknown;
  raw?: string;
  key?: string | null;
  ip?: string;
  on?: Running;
}

let main: Running;

async function call(method: string, path: string, options: CallOptions = {}): Promise<Reply> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  if (method !== 'GET' && options.key !== null) {
    headers['idempotency-key'] = options.key ?? randomUUID();
  }
  if (options.ip !== undefined) headers['x-forwarded-for'] = options.ip;
  const sent =
    options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const res = await fetch(`${(options.on ?? main).base}${path}`, {
    method,
    headers,
    ...(sent === undefined ? {} : { body: sent }),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    body: text === '' ? undefined : (JSON.parse(text) as unknown),
  };
}

let ipCounter = 0;
const freshIp = () => `203.0.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;

const signIn = (username: string, password = PASSWORD, ip = freshIp(), on?: Running) =>
  call('POST', '/auth/login', {
    body: { username, password },
    key: null,
    ip,
    ...(on === undefined ? {} : { on }),
  });

/** Five wrong passwords from one address, then proof that the right one is refused there. */
async function lock(username: string, ip = freshIp(), on?: Running): Promise<string> {
  for (let i = 0; i < 5; i++) expect((await signIn(username, WRONG, ip, on)).status).toBe(401);
  await expectLocked(username, ip, on);
  return ip;
}
async function expectLocked(username: string, ip: string, on?: Running): Promise<void> {
  const reply = await signIn(username, PASSWORD, ip, on);
  expect(reply.status).toBe(429);
  expect(reply.body).toMatchObject({ code: 'rate_limited' });
  expect(Number(reply.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
}
async function expectSignsIn(username: string, ip: string, on?: Running): Promise<void> {
  const reply = await signIn(username, PASSWORD, ip, on);
  expect(reply.status, reply.text).toBe(200);
}

const unlock = (
  target: string,
  token: string | undefined,
  options: Omit<CallOptions, 'token'> = {},
) =>
  call('POST', `/operators/${target}/unlock-login`, {
    token,
    ...('raw' in options || 'body' in options ? {} : { body: { reason: REASON } }),
    ...options,
  });

/** Status, code, Problem schema, known code, and the status is declared by the operation. */
function expectProblem(reply: Reply, status: number, code: string, operationId?: string): void {
  expect(reply.status, reply.text).toBe(status);
  expect(reply.body).toMatchObject({ status, code });
  expect(reply.headers.get('content-type')).toContain('application/problem+json');
  expect(reply.headers.get('cache-control')).toBe('no-store');
  expect(ajv.getSchema('api#/components/schemas/Problem')?.(reply.body)).toBe(true);
  expect(KNOWN, `${code} is not in KnownProblemCode`).toContain(code);
  if (operationId !== undefined) {
    expect(
      Object.keys(operation(operationId).responses),
      `${operationId} does not declare ${status}`,
    ).toContain(String(status));
  }
}
const expectUnlockProblem = (reply: Reply, status: number, code: string) =>
  expectProblem(reply, status, code, 'unlockOperatorLogin');

// ------------------------------------------------------------------------------------ seeding

let counter = 0;
const nextName = (prefix: string) => `${prefix}.${++counter}`;
let passwordHash: string;
let ownerSetId: string;

interface Operator {
  readonly id: string;
  readonly username: string;
}

async function mkOperator(
  options: {
    prefix?: string;
    status?: 'active' | 'disabled';
    mustChange?: boolean;
    mustChangeBy?: string;
    permissions?: string[];
    branchId?: string | null;
    owner?: boolean;
  } = {},
): Promise<Operator> {
  const username = nextName(options.prefix ?? 'op');
  const id = (
    await q(
      `INSERT INTO operators (id, username, display_name, password_hash, status, must_change_password, must_change_by)
       VALUES (uuidv7(), $1, $1, $2, $3, $4, $5) RETURNING id`,
      [
        username,
        passwordHash,
        options.status ?? 'active',
        options.mustChange ?? false,
        options.mustChangeBy ?? null,
      ],
    )
  )[0]!.id as string;
  let setId: string | undefined;
  if (options.owner === true) setId = ownerSetId;
  else if (options.permissions !== undefined) {
    setId = (
      await q(`INSERT INTO permission_sets (id, name) VALUES (uuidv7(), $1) RETURNING id`, [
        `set ${username}`,
      ])
    )[0]!.id as string;
    for (const key of options.permissions) {
      await q(
        `INSERT INTO permission_set_items (permission_set_id, permission_key) VALUES ($1, $2)`,
        [setId, key],
      );
    }
  }
  if (setId !== undefined) {
    await q(
      `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
       VALUES (uuidv7(), $1, $2, $3)`,
      [id, setId, options.branchId ?? null],
    );
  }
  return { id, username };
}

async function mkBranch(): Promise<string> {
  const code = `U${String(++counter).padStart(4, '0')}`;
  return (
    await q('INSERT INTO branches (id, code, name) VALUES (uuidv7(), $1, $1) RETURNING id', [code])
  )[0]!.id as string;
}

async function tokenOf(who: Operator): Promise<string> {
  const reply = await signIn(who.username);
  expect(reply.status, reply.text).toBe(200);
  return reply.body.accessToken as string;
}

const operatorRow = async (id: string) =>
  (await q('SELECT * FROM operators WHERE id = $1', [id]))[0]!;
const unlockAudits = (id: string) =>
  q(`SELECT * FROM audit_log WHERE action = 'operator.login_unlocked' AND entity_id = $1`, [id]);
const allUnlockAudits = async () =>
  (await q(`SELECT 1 FROM audit_log WHERE action = 'operator.login_unlocked'`)).length;
const storedKeys = (key: string) => q('SELECT * FROM idempotency_keys WHERE key = $1', [key]);

/** Holds the management lock in a transaction of its own until released. */
async function holdManagementLock(): Promise<() => Promise<void>> {
  const client = await sandbox.superClient();
  await client.query('BEGIN');
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('club.management', 0))`);
  return async () => {
    await client.query('COMMIT');
    await client.end();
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

/** Makes every audit row about `entityId` fail with the given SQLSTATE, until the returned undo. */
async function breakAudit(entityId: string, sqlState: string): Promise<() => Promise<void>> {
  const name = `it_break_${++counter}`;
  await q(
    `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       IF NEW.entity_id = '${entityId}' THEN
         RAISE EXCEPTION 'broken on purpose' USING ERRCODE = '${sqlState}';
       END IF;
       RETURN NEW;
     END $$`,
  );
  await q(
    `CREATE TRIGGER ${name} BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION ${name}()`,
  );
  return async () => {
    await q(`DROP TRIGGER ${name} ON audit_log`);
    await q(`DROP FUNCTION ${name}()`);
  };
}

// ------------------------------------------------------------------------------------ set-up

let owner: Operator;
let ownerToken: string;
let branchId: string;

beforeAll(async () => {
  sandbox = await Sandbox.create();
  asSuper = (work) => sandbox.as(sandbox.superUrl(), work);
  await sandbox.migrate(defaultMigrationsDir());
  await q("INSERT INTO organization (id, name) VALUES (uuidv7(), 'Pixel Arena')");
  ownerSetId = (await q(`SELECT id FROM permission_sets WHERE system_key = 'owner'`))[0]!
    .id as string;
  main = await startApp();
  passwordHash = await main.app.get(PasswordHasher).hash(PASSWORD);
  branchId = await mkBranch();
  owner = await mkOperator({ prefix: 'owner', owner: true });
  ownerToken = await tokenOf(owner);
});

afterAll(async () => {
  await Promise.all(running.map((r) => r.app.close()));
  await sandbox?.destroy();
});

// ==================================================================================== (a) unlock

describe('P1-15 / P1-37: a locked account can be unlocked by the owner', () => {
  it('rule-10 a login locked by failed attempts works again after the owner unlocks it (204, no body)', async () => {
    const who = await mkOperator();
    const ip = await lock(who.username);
    const reply = await unlock(who.id, ownerToken);
    expect(reply.status, reply.text).toBe(204);
    expect(reply.text).toBe('');
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(reply.headers.get('pragma')).toBe('no-cache');
    await expectSignsIn(who.username, ip);
  });

  it('unlocks every client address at once, whatever the letter case of the attempts', async () => {
    const who = await mkOperator();
    const first = await lock(who.username);
    const second = await lock(who.username.toUpperCase());
    expect((await unlock(who.id, ownerToken)).status).toBe(204);
    await expectSignsIn(who.username, first);
    await expectSignsIn(who.username, second);
  });

  it('starts the count again: it takes five new failures to lock the same address', async () => {
    const who = await mkOperator();
    const ip = await lock(who.username);
    expect((await unlock(who.id, ownerToken)).status).toBe(204);
    for (let i = 0; i < 4; i++) expect((await signIn(who.username, WRONG, ip)).status).toBe(401);
    await expectSignsIn(who.username, ip);
    await lock(who.username, ip);
  });

  it('unlocks only the named operator', async () => {
    const [a, b] = [await mkOperator(), await mkOperator()];
    const ipA = await lock(a.username);
    const ipB = await lock(b.username);
    expect((await unlock(a.id, ownerToken)).status).toBe(204);
    await expectSignsIn(a.username, ipA);
    await expectLocked(b.username, ipB);
  });

  it('lets one owner unlock another owner', async () => {
    const other = await mkOperator({ prefix: 'owner', owner: true });
    const ip = await lock(other.username);
    expect((await unlock(other.id, ownerToken)).status).toBe(204);
    await expectSignsIn(other.username, ip);
  });
});

describe('rule-10 unlock is enforced in the API: only an owner may', () => {
  let target: Operator;
  let ip: string;
  beforeAll(async () => {
    target = await mkOperator();
    ip = await lock(target.username);
  });

  async function expectRefused(reply: Reply, status: number, code: string): Promise<void> {
    expectUnlockProblem(reply, status, code);
    expect(await unlockAudits(target.id)).toEqual([]);
    await expectLocked(target.username, ip);
  }

  it('401 when signed out, or with a made-up token', async () => {
    await expectRefused(await unlock(target.id, undefined), 401, 'unauthenticated');
    await expectRefused(await unlock(target.id, 'aaa.bbb.ccc'), 401, 'unauthenticated');
  });

  it('401 for an owner who was disabled or whose session was ended', async () => {
    const gone = await mkOperator({ prefix: 'owner', owner: true });
    const goneToken = await tokenOf(gone);
    await q(`UPDATE operators SET status = 'disabled', version = version + 1 WHERE id = $1`, [
      gone.id,
    ]);
    await expectRefused(await unlock(target.id, goneToken), 401, 'unauthenticated');

    const signedOut = await mkOperator({ prefix: 'owner', owner: true });
    const oldToken = await tokenOf(signedOut);
    await q(
      `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE operator_id = $1`,
      [signedOut.id],
    );
    await expectRefused(await unlock(target.id, oldToken), 401, 'unauthenticated');
  });

  it('403 password_change_required for an owner who must change their password', async () => {
    const fresh = await mkOperator({ prefix: 'owner', owner: true, mustChange: true });
    await expectRefused(
      await unlock(target.id, await tokenOf(fresh)),
      403,
      'password_change_required',
    );
  });

  it('403 forbidden without operators.manage (nothing, or only operators.view)', async () => {
    for (const permissions of [['hosts.view'], ['operators.view']]) {
      const who = await mkOperator({ permissions });
      await expectRefused(await unlock(target.id, await tokenOf(who)), 403, 'forbidden');
    }
  });

  it('403 owner_required with operators.manage but without the Owner set', async () => {
    const manager = await mkOperator({
      permissions: ['operators.view', 'operators.manage', 'permission_sets.manage'],
    });
    const token = await tokenOf(manager);
    await expectRefused(await unlock(target.id, token), 403, 'owner_required');
    // The same answer whether or not the target exists, and for their own account.
    expectUnlockProblem(await unlock(randomUUID(), token), 403, 'owner_required');
    expectUnlockProblem(await unlock(manager.id, token), 403, 'owner_required');
  });

  it('403 owner_required even when the manager holds every permission through an ordinary set', async () => {
    const keys = (await q('SELECT DISTINCT permission_key AS k FROM permission_set_items')).map(
      (r) => r.k as string,
    );
    const everything = await mkOperator({
      permissions: [...new Set([...keys, 'operators.manage'])],
    });
    await expectRefused(await unlock(target.id, await tokenOf(everything)), 403, 'owner_required');
  });

  it('403 forbidden for another-branch operators: operators.manage held in one branch only', async () => {
    for (const branch of [branchId, await mkBranch()]) {
      const branchOnly = await mkOperator({
        permissions: ['operators.view', 'operators.manage'],
        branchId: branch,
      });
      await expectRefused(await unlock(target.id, await tokenOf(branchOnly)), 403, 'forbidden');
    }
  });

  it('403 cannot_modify_self: an owner cannot unlock their own account', async () => {
    const self = await mkOperator({ prefix: 'owner', owner: true });
    const token = await tokenOf(self);
    const selfIp = await lock(self.username);
    expectUnlockProblem(await unlock(self.id, token), 403, 'cannot_modify_self');
    // An upper-case spelling of the own id must not get round the check.
    const upper = await unlock(self.id.toUpperCase(), token);
    expect([403, 404]).toContain(upper.status);
    expect(await unlockAudits(self.id)).toEqual([]);
    await expectLocked(self.username, selfIp);
  });
});

describe('unlock: which targets', () => {
  it('404 not_found for an unknown operator id and for malformed ids', async () => {
    const before = await allUnlockAudits();
    for (const id of [randomUUID(), 'not-a-uuid', '1', "'%20OR%201=1--", 'a'.repeat(200)]) {
      expectUnlockProblem(await unlock(id, ownerToken), 404, 'not_found');
    }
    expect(await allUnlockAudits()).toBe(before);
  });

  it('a disabled operator can be unlocked and stays disabled; nothing on the account changes', async () => {
    const who = await mkOperator({
      mustChange: true,
      mustChangeBy: '2020-01-01T00:00:00Z',
    });
    const session = await signIn(who.username);
    expect(session.status).toBe(401); // the temporary password has expired
    await q(`UPDATE operators SET status = 'disabled', version = version + 1 WHERE id = $1`, [
      who.id,
    ]);
    const before = await operatorRow(who.id);
    expect((await unlock(who.id, ownerToken)).status).toBe(204);
    expect(await operatorRow(who.id)).toEqual(before);
    expect((await signIn(who.username)).status).toBe(401);
    expect(await unlockAudits(who.id)).toHaveLength(1);
  });

  it('does not change the sessions of the unlocked operator', async () => {
    const who = await mkOperator();
    await tokenOf(who);
    const sessions = () =>
      q('SELECT * FROM operator_sessions WHERE operator_id = $1 ORDER BY id', [who.id]);
    const before = await sessions();
    const row = await operatorRow(who.id);
    expect((await unlock(who.id, ownerToken)).status).toBe(204);
    expect(await sessions()).toEqual(before);
    expect(await operatorRow(who.id)).toEqual(row);
  });

  it('a target that is not locked is also answered 204, and audited', async () => {
    const who = await mkOperator();
    expect((await unlock(who.id, ownerToken)).status).toBe(204);
    expect(await unlockAudits(who.id)).toHaveLength(1);
    await expectSignsIn(who.username, freshIp());
  });
});

describe('unlock: input validation', () => {
  let target: Operator;
  let ip: string;
  beforeAll(async () => {
    target = await mkOperator();
    ip = await lock(target.username);
  });
  afterAll(async () => {
    await expectLocked(target.username, ip);
    expect(await unlockAudits(target.id)).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['no reason', {}],
    ['an empty reason', { reason: '' }],
    ['a reason of spaces only', { reason: '   ' }],
    ['a reason of 501 characters', { reason: 'a '.repeat(251).slice(0, 501) }],
    ['a number as reason', { reason: 5 }],
    ['a null reason', { reason: null }],
    ['an array as reason', { reason: ['x'] }],
    ['a reason with a NUL character', { reason: 'bad\u0000reason' }],
  ])('400 validation_failed at /reason for %s', async (_label, body) => {
    const key = randomUUID();
    const reply = await unlock(target.id, ownerToken, { body, key });
    expectUnlockProblem(reply, 400, 'validation_failed');
    expect(reply.body.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ pointer: '/reason' })]),
    );
    expect(await storedKeys(key)).toEqual([]);
  });

  it.each(['version', 'operatorId', 'allAddresses', 'password'])(
    '400 validation_failed, unknown_field, for the extra body field %s',
    async (field) => {
      const reply = await unlock(target.id, ownerToken, { body: { reason: REASON, [field]: 1 } });
      expectUnlockProblem(reply, 400, 'validation_failed');
      expect(reply.body.errors).toEqual([{ pointer: `/${field}`, code: 'unknown_field' }]);
    },
  );

  it('400 for a missing body and for a body that is not JSON', async () => {
    expect((await unlock(target.id, ownerToken, { body: undefined })).status).toBe(400);
    expectUnlockProblem(
      await unlock(target.id, ownerToken, { raw: '{"reason":' }),
      400,
      'bad_request',
    );
  });

  it('400 idempotency_key_missing without the header, and bad_request for a key that is no UUID', async () => {
    expectUnlockProblem(
      await unlock(target.id, ownerToken, { key: null }),
      400,
      'idempotency_key_missing',
    );
    expectUnlockProblem(
      await unlock(target.id, ownerToken, { key: 'NOT-A-UUID' }),
      400,
      'bad_request',
    );
  });

  it('422 reason_not_allowed for a reason that looks as if it holds a secret; the secret is kept nowhere', async () => {
    const key = randomUUID();
    const logged = main.capture.raw.length;
    const reply = await unlock(target.id, ownerToken, {
      body: { reason: `his password: ${SECRET}` },
      key,
    });
    expectUnlockProblem(reply, 422, 'reason_not_allowed');
    expect(reply.body.errors).toEqual([{ pointer: '/reason', code: 'invalid_value' }]);
    expect(reply.text).not.toContain(SECRET);
    expect(main.capture.raw.slice(logged).join('\n')).not.toContain(SECRET);
    expect(await storedKeys(key)).toEqual([]);
    const audit = await q(`SELECT 1 FROM audit_log WHERE reason LIKE $1 OR changes::text LIKE $1`, [
      `%${SECRET}%`,
    ]);
    expect(audit).toEqual([]);
  });

  it('accepts a reason of exactly 500 characters', async () => {
    const who = await mkOperator();
    const reason = 'ok '.repeat(200).slice(0, 499) + 'x';
    const reply = await unlock(who.id, ownerToken, { body: { reason } });
    expect(reply.status, reply.text).toBe(204);
    expect((await unlockAudits(who.id))[0]).toMatchObject({ reason });
  });
});

describe('rule-11 unlock and double submits', () => {
  it('a replay of the same key and body answers 204 and does not wipe failures counted since', async () => {
    const who = await mkOperator();
    await lock(who.username);
    const key = randomUUID();
    expect((await unlock(who.id, ownerToken, { key })).status).toBe(204);
    const ip = await lock(who.username);
    const replay = await unlock(who.id, ownerToken, { key });
    expect(replay.status, replay.text).toBe(204);
    expect(replay.text).toBe('');
    await expectLocked(who.username, ip);
    expect(await unlockAudits(who.id)).toHaveLength(1);
    // A new key is a new unlock.
    expect((await unlock(who.id, ownerToken)).status).toBe(204);
    await expectSignsIn(who.username, ip);
  });

  it('422 idempotency_key_reused for the same key with another reason, and nothing is unlocked', async () => {
    const who = await mkOperator();
    const key = randomUUID();
    expect((await unlock(who.id, ownerToken, { key })).status).toBe(204);
    const ip = await lock(who.username);
    expectUnlockProblem(
      await unlock(who.id, ownerToken, { key, body: { reason: 'Another reason' } }),
      422,
      'idempotency_key_reused',
    );
    await expectLocked(who.username, ip);
    expect(await unlockAudits(who.id)).toHaveLength(1);
  });

  it('parallel double-taps with one key unlock once', async () => {
    const who = await mkOperator();
    const ip = await lock(who.username);
    const key = randomUUID();
    const replies = await Promise.all(
      Array.from({ length: 4 }, () => unlock(who.id, ownerToken, { key })),
    );
    expect(replies.map((r) => r.status)).toEqual([204, 204, 204, 204]);
    expect(await unlockAudits(who.id)).toHaveLength(1);
    await expectSignsIn(who.username, ip);
  });

  it('a stored answer is not given to a caller who is no longer signed in', async () => {
    const who = await mkOperator();
    const second = await mkOperator({ prefix: 'owner', owner: true });
    const token = await tokenOf(second);
    const key = randomUUID();
    expect((await unlock(who.id, token, { key })).status).toBe(204);
    await q(`UPDATE operators SET status = 'disabled', version = version + 1 WHERE id = $1`, [
      second.id,
    ]);
    expectUnlockProblem(await unlock(who.id, token, { key }), 401, 'unauthenticated');
  });
});

describe('rule-10 unlock is audited (who, what, why, which app)', () => {
  it('records actor, target, reason and the web app, with no changes and no secrets', async () => {
    const who = await mkOperator();
    expect((await unlock(who.id, ownerToken)).status).toBe(204);
    const entries = await unlockAudits(who.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      actor_type: 'operator',
      actor_id: owner.id,
      action: 'operator.login_unlocked',
      entity_type: 'operator',
      entity_id: who.id,
      reason: REASON,
      app: 'manager_web',
      changes: {},
    });
    expect(entries[0]!.occurred_at).toBeInstanceOf(Date);
  });

  it('records the mobile app when the owner signed in on mobile', async () => {
    const who = await mkOperator();
    const mobile = await call('POST', '/auth/mobile/login', {
      body: { username: owner.username, password: PASSWORD },
      key: null,
      ip: freshIp(),
    });
    expect(mobile.status, mobile.text).toBe(200);
    expect((await unlock(who.id, mobile.body.accessToken as string)).status).toBe(204);
    expect((await unlockAudits(who.id))[0]).toMatchObject({ app: 'manager_mobile' });
  });

  it('if the audit entry cannot be written, the account stays locked and the key can be retried', async () => {
    const who = await mkOperator();
    const ip = await lock(who.username);
    const key = randomUUID();
    const undo = await breakAudit(who.id, 'P0001');
    try {
      expect((await unlock(who.id, ownerToken, { key })).status).toBe(500);
      await expectLocked(who.username, ip);
      expect(await storedKeys(key)).toEqual([]);
    } finally {
      await undo();
    }
    expect((await unlock(who.id, ownerToken, { key })).status).toBe(204);
    await expectSignsIn(who.username, ip);
  });
});

describe('unlock: what it deliberately does not clear', () => {
  it('the per-username delay is cleared with the failures counted for the name', async () => {
    const small = await startApp({ AUTH_LOGIN_USER_MAX_FAILURES: '3' });
    const who = await mkOperator();
    for (let i = 0; i < 3; i++) await signIn(who.username, WRONG, freshIp(), small);
    small.sleeps.length = 0;
    await expectSignsIn(who.username, freshIp(), small);
    expect(small.sleeps).toEqual([5000]);
    expect((await unlock(who.id, ownerToken, { on: small })).status).toBe(204);
    small.sleeps.length = 0;
    await expectSignsIn(who.username, freshIp(), small);
    expect(small.sleeps).toEqual([]);
  });

  it('the delay per client address across usernames stays', async () => {
    const small = await startApp({ AUTH_LOGIN_IP_MAX_FAILURES: '4' });
    const [who, bystander] = [await mkOperator(), await mkOperator()];
    const ip = freshIp();
    for (let i = 0; i < 4; i++) await signIn(nextName('guess'), WRONG, ip, small);
    expect((await unlock(who.id, ownerToken, { on: small })).status).toBe(204);
    small.sleeps.length = 0;
    await expectSignsIn(bystander.username, ip, small);
    expect(small.sleeps).toEqual([5000]);
  });

  it('the refusal of an address that floods logins stays, also for the unlocked name', async () => {
    const small = await startApp({
      AUTH_LOGIN_IP_MAX_FAILURES: '3',
      AUTH_LOGIN_IP_REFUSE_MULTIPLIER: '2',
    });
    const who = await mkOperator();
    const ip = freshIp();
    for (let i = 0; i < 4; i++) await signIn(who.username, WRONG, ip, small);
    for (let i = 0; i < 2; i++) await signIn(nextName('guess'), WRONG, ip, small);
    expect((await signIn(who.username, PASSWORD, ip, small)).status).toBe(429);
    expect((await unlock(who.id, ownerToken, { on: small })).status).toBe(204);
    await expectLocked(who.username, ip, small);
  });

  it('the limit on change-password stays', async () => {
    const who = await mkOperator();
    const change = async (token: string, currentPassword: string) =>
      call('POST', '/auth/change-password', {
        token,
        body: { currentPassword, newPassword: 'a brand new passphrase 2026' },
      });
    const first = await tokenOf(who);
    for (let i = 0; i < 5; i++) {
      expect((await change(first, WRONG)).body).toMatchObject({
        code: 'current_password_incorrect',
      });
    }
    expect((await unlock(who.id, ownerToken)).status).toBe(204);
    const again = await change(await tokenOf(who), PASSWORD);
    expect(again.status).toBe(429);
    expect(again.body).toMatchObject({ code: 'rate_limited' });
  });
});

describe('unlock: answers match the contract', () => {
  it('the contract declares 204 and the error statuses the operation answers, and audits it', () => {
    const op = operation('unlockOperatorLogin') as unknown as Record<string, unknown>;
    expect(Object.keys(op.responses as object)).toEqual(
      expect.arrayContaining(['204', '400', '401', '403', '404', '409', '422']),
    );
    expect(op['x-audit-action']).toBe('operator.login_unlocked');
    expect(op['x-required-permission']).toBe('operators.manage');
  });

  it('a busy lock answers 409 operation_in_progress on unlock, and nothing is unlocked', async () => {
    const quick = await startApp({ DB_LOCK_TIMEOUT_MS: '300' });
    const who = await mkOperator();
    const ip = await lock(who.username);
    const key = randomUUID();
    const release = await holdManagementLock();
    try {
      expectUnlockProblem(
        await unlock(who.id, ownerToken, { key, on: quick }),
        409,
        'operation_in_progress',
      );
    } finally {
      await release();
    }
    await expectLocked(who.username, ip);
    expect((await unlock(who.id, ownerToken, { key, on: quick })).status).toBe(204);
  });
});

// ==================================================================================== (b) codes

describe('P1-37: every error code the server sends is in the contract', () => {
  const listed = [
    'reason_not_allowed',
    'operator_already_disabled',
    'operator_not_disabled',
    'operation_in_progress',
    'branch_already_archived',
    'conflict',
    'idempotency_request_in_progress',
  ];
  // The English and Filipino messages of every KnownProblemCode are tested in
  // packages/ui-shared/src/acceptance.test.ts ("i18n: contract problem codes"); this package may not
  // import ui-shared.
  it.each(listed)('%s is a known code of the contract', (code) => {
    expect(KNOWN).toContain(code);
  });

  it('every problem code written in the server source is a known code', () => {
    const root = new URL('../../src/', import.meta.url);
    const found = new Map<string, string>();
    const patterns = [
      /(?:problem|problemFor|ProblemException)\(\s*[\w.]+,\s*(?:\{\s*code:\s*)?'([a-z_]+)'/g,
      /\bforbidden\(\s*'([a-z_]+)'/g,
      /const (?:CSRF_FAILED|REFRESH_INVALID) = '([a-z_]+)'/g,
    ];
    const blocks = /const (?:ProblemCodes|IdempotencyCodes) = \{([\s\S]*?)\} as const/g;
    for (const file of fs.readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
      const text = fs.readFileSync(new URL(file.replaceAll('\\', '/'), root), 'utf8');
      for (const pattern of patterns) {
        for (const match of text.matchAll(pattern)) found.set(match[1]!, file);
      }
      for (const block of text.matchAll(blocks)) {
        for (const match of block[1]!.matchAll(/:\s*'([a-z_]+)'/g)) found.set(match[1]!, file);
      }
    }
    // The scan itself must still see the codes it is meant to see.
    expect([...found.keys()]).toEqual(
      expect.arrayContaining(listed.filter((c) => c !== 'idempotency_request_in_progress')),
    );
    expect([...found.keys()]).toContain('idempotency_request_in_progress');
    const missing = [...found].filter(([code]) => !KNOWN.includes(code));
    expect(missing).toEqual([]);
  });

  it('operator_already_disabled and operator_not_disabled are what disable and enable answer', async () => {
    const disabled = await mkOperator({ status: 'disabled' });
    const active = await mkOperator();
    expectProblem(
      await call('POST', `/operators/${disabled.id}/disable`, {
        token: ownerToken,
        body: { version: 1, reason: REASON },
      }),
      409,
      'operator_already_disabled',
      'disableOperator',
    );
    expectProblem(
      await call('POST', `/operators/${active.id}/enable`, {
        token: ownerToken,
        body: { version: 1, reason: REASON },
      }),
      409,
      'operator_not_disabled',
      'enableOperator',
    );
  });

  it('reason_not_allowed (422 at /reason) is what disable and enable answer for a secret, changing nothing', async () => {
    const active = await mkOperator();
    const disabled = await mkOperator({ status: 'disabled' });
    for (const [who, action, operationId] of [
      [active, 'disable', 'disableOperator'],
      [disabled, 'enable', 'enableOperator'],
    ] as const) {
      const before = await operatorRow(who.id);
      const reply = await call('POST', `/operators/${who.id}/${action}`, {
        token: ownerToken,
        body: { version: before.version, reason: `password: ${SECRET}` },
      });
      expectProblem(reply, 422, 'reason_not_allowed', operationId);
      expect(reply.body.errors).toEqual([{ pointer: '/reason', code: 'invalid_value' }]);
      expect(reply.text).not.toContain(SECRET);
      expect(await operatorRow(who.id)).toEqual(before);
    }
  });

  it('branch_already_archived is what archiving an archived branch answers', async () => {
    const id = await mkBranch();
    const version = async () =>
      (await q('SELECT version FROM branches WHERE id = $1', [id]))[0]!.version as number;
    const archive = async () =>
      call('POST', `/branches/${id}/archive`, {
        token: ownerToken,
        body: { version: await version(), reason: REASON },
      });
    const first = await archive();
    expect(first.status, first.text).toBeLessThan(300);
    expectProblem(await archive(), 409, 'branch_already_archived', 'archiveBranch');
  });

  it('operation_in_progress is what other management changes answer while one holds the lock', async () => {
    const quick = await startApp({ DB_LOCK_TIMEOUT_MS: '300' });
    const release = await holdManagementLock();
    try {
      expectProblem(
        await call('POST', '/branches', {
          token: ownerToken,
          on: quick,
          body: { code: 'BUSY', name: 'Busy' },
        }),
        409,
        'operation_in_progress',
        'createBranch',
      );
      expectProblem(
        await call('POST', '/permission-sets', {
          token: ownerToken,
          on: quick,
          body: { name: nextName('busy set'), permissions: ['hosts.view'] },
        }),
        409,
        'operation_in_progress',
        'createPermissionSet',
      );
    } finally {
      await release();
    }
  });

  it('conflict (with Retry-After) is answered when a write loses every transaction retry; nothing is saved', async () => {
    const who = await mkOperator();
    const ip = await lock(who.username);
    const key = randomUUID();
    const undo = await breakAudit(who.id, '40001');
    try {
      const reply = await unlock(who.id, ownerToken, { key });
      expectUnlockProblem(reply, 409, 'conflict');
      expect(Number(reply.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(await storedKeys(key)).toEqual([]);
      await expectLocked(who.username, ip);
    } finally {
      await undo();
    }
    expect((await unlock(who.id, ownerToken, { key })).status).toBe(204);
  });

  it('idempotency_request_in_progress (with Retry-After) is answered while the same key still runs', async () => {
    const patient = await startApp({ DB_LOCK_TIMEOUT_MS: '30000' });
    const who = await mkOperator();
    const key = randomUUID();
    const release = await holdManagementLock();
    let first: Promise<Reply>;
    try {
      first = unlock(who.id, ownerToken, { key, on: patient });
      await waitUntilBlocked();
      const second = await unlock(who.id, ownerToken, { key, on: patient });
      expectUnlockProblem(second, 409, 'idempotency_request_in_progress');
      expect(Number(second.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    } finally {
      await release();
    }
    expect((await first).status).toBe(204);
    expect(await unlockAudits(who.id)).toHaveLength(1);
  });
});
