import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../../src/bootstrap/run.js';
import { loadConfig } from '../../src/common/config/config.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { Database, DatabaseModule, DatabaseQueryError } from '../../src/db/index.js';
import { AuditModule, AuditService } from '../../src/modules/audit/index.js';
import {
  AccessTokenPrincipalSource,
  AccessTokenService,
  AuthModule,
  LoginService,
  PasswordHasher,
  UnlockService,
  loadAuthConfig,
} from '../../src/modules/auth/index.js';
import { ChangePasswordService } from '../../src/modules/auth/change-password.service.js';
import { QueueFullError } from '../../src/modules/auth/semaphore.js';
import { addressOf, captureLogger, validEnv, type LogCapture } from '../helpers.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

/**
 * P1-14: operator login against real PostgreSQL. Covers the five acceptance criteria: Argon2id
 * with recorded parameters, one answer and similar timing for every failure, limits stored in
 * PostgreSQL with an owner unlock, disabled and must-change accounts, and the audit rows.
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
const schema = (name: string) => {
  const validate = ajv.getSchema(`api#/components/schemas/${name}`);
  if (!validate) throw new Error(`contract schema ${name} not found`);
  return validate;
};

const KEY_A = 'Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa';
const KEY_B = 'Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb';
const KEY_C = 'Hd5vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMc';
const authEnv = {
  AUTH_JWT_SIGNING_KEY: KEY_A,
  AUTH_IDENTIFIER_HMAC_KEY: KEY_B,
  // The smallest allowed cost, so that the suite is fast. The proposed defaults are tested in unit tests.
  AUTH_ARGON2_MEMORY_KIB: '19456',
  AUTH_ARGON2_TIME_COST: '2',
};
const PASSWORD = 'correct horse battery staple';
const NEW_PASSWORD = 'a brand new passphrase 2026';

let sandbox: Sandbox;
let asSuper: <T>(work: (c: Client) => Promise<T>) => Promise<T>;
const sleeps: number[] = [];
/** When set, the throttle delay waits for it, so a test can hold requests asleep. */
let sleepGate: Promise<void> | undefined;

interface Running {
  readonly app: INestApplication;
  readonly base: string;
  readonly capture: LogCapture;
  readonly logins: LoginService;
  readonly unlocks: UnlockService;
  readonly hasher: PasswordHasher;
  readonly tokens: AccessTokenService;
  readonly database: Database;
}
const running: Running[] = [];

async function startApp(env: Record<string, string> = {}): Promise<Running> {
  const { capture, logger } = captureLogger();
  const config = loadConfig({
    ...validEnv,
    DATABASE_URL: sandbox.appUrl(),
    NODE_ENV: 'test',
    LOG_LEVEL: 'debug',
    // Any 32 bytes: change-password hashes its request for the idempotency layer.
    IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
  });
  const auth = AuthModule.register({
    config: loadAuthConfig({ ...authEnv, ...env }),
    sleep: (ms) => {
      sleeps.push(ms);
      return sleepGate ?? Promise.resolve();
    },
  });
  const app = await createApiApp(
    config,
    logger,
    [DatabaseModule.register(), AuditModule.register(), auth],
    { principalSource: AccessTokenPrincipalSource },
  );
  await app.listen(0, '127.0.0.1');
  const started: Running = {
    app,
    base: `http://127.0.0.1:${addressOf(app).port}/api/v1`,
    capture,
    logins: app.get(LoginService),
    unlocks: app.get(UnlockService),
    hasher: app.get(PasswordHasher),
    tokens: app.get(AccessTokenService),
    database: app.get(Database),
  };
  running.push(started);
  return started;
}

async function stop(r: Running): Promise<void> {
  running.splice(running.indexOf(r), 1);
  await r.app.close();
}

let api: Running;
let ownerId: string;
let mariaId: string;
let branchId: string;

interface Reply {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  code: string;
  errors: { pointer: string; code: string }[];
  operator: {
    id: string;
    sessionId: string;
    mustChangePassword: boolean;
    permissions: { permission: string; allBranches: boolean }[];
    branches: { code: string }[];
  };
}

interface Seeded {
  readonly id: string;
  readonly username: string;
}
async function seedOperator(
  username: string,
  options: {
    password?: string;
    hash?: string;
    status?: string;
    mustChange?: boolean;
    mustChangeBy?: string;
    set?: 'owner' | 'front' | 'plain';
  } = {},
): Promise<Seeded> {
  const id = randomUUID();
  const hash = options.hash ?? (await api.hasher.hash(options.password ?? PASSWORD));
  await asSuper(async (c) => {
    await c.query(
      `INSERT INTO operators (id, username, display_name, password_hash, status, must_change_password, must_change_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        id,
        username,
        `Display ${username}`,
        hash,
        options.status ?? 'active',
        options.mustChange ?? false,
        options.mustChangeBy ?? null,
      ],
    );
    if (options.set === 'owner') {
      await c.query(
        `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
         SELECT uuidv7(), $1, id, NULL FROM permission_sets WHERE system_key = 'owner'`,
        [id],
      );
    } else if (options.set === 'front') {
      await c.query(
        `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
         SELECT uuidv7(), $1, id, $2 FROM permission_sets WHERE name = 'Front desk'`,
        [id, branchId],
      );
    }
  });
  return { id, username };
}

let counter = 0;
const nextName = (prefix: string) => `${prefix}${++counter}`;
let ipCounter = 0;
const freshIp = () => `198.51.100.${(++ipCounter % 250) + 1}`;

const rows = (text: string, values: unknown[] = []) => asSuper((c) => rowsOf(c, text, values));
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

async function post(
  r: Running,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; text: string; json: Reply }> {
  // The contract requires an Idempotency-Key on change-password; 'omit' leaves it out.
  const extra: Record<string, string> =
    path === '/auth/change-password' ? { 'idempotency-key': randomUUID() } : {};
  const sent: Record<string, string> = { 'content-type': 'application/json', ...extra, ...headers };
  if (sent['idempotency-key'] === 'omit') delete sent['idempotency-key'];
  const res = await fetch(`${r.base}${path}`, {
    method: 'POST',
    headers: sent,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: Reply = {} as Reply;
  try {
    json = JSON.parse(text) as Reply;
  } catch {
    // no body
  }
  return { status: res.status, headers: res.headers, text, json };
}

const login = (r: Running, username: string, password = PASSWORD, extra: object = {}) =>
  post(r, '/auth/login', { username, password, ...extra });

beforeAll(async () => {
  sandbox = await Sandbox.create();
  asSuper = (work) => sandbox.as(sandbox.superUrl(), work);
  await sandbox.migrate(defaultMigrationsDir());
  branchId = randomUUID();
  await asSuper(async (c) => {
    await c.query(`INSERT INTO organization (id, name) VALUES ($1, 'Pixel Arena')`, [randomUUID()]);
    await c.query(`INSERT INTO branches (id, code, name) VALUES ($1, 'QC', 'Quezon City')`, [
      branchId,
    ]);
    const setId = randomUUID();
    await c.query(`INSERT INTO permission_sets (id, name) VALUES ($1, 'Front desk')`, [setId]);
    await c.query(
      `INSERT INTO permission_set_items (permission_set_id, permission_key) VALUES ($1, 'sales.create'), ($1, 'mobile.use')`,
      [setId],
    );
  });
  api = await startApp();
  ownerId = (await seedOperator('owner.one', { set: 'owner' })).id;
  mariaId = (await seedOperator('maria.santos', { set: 'front' })).id;
});
afterAll(async () => {
  await Promise.all(running.map((r) => r.app.close()));
  await sandbox.destroy();
});

describe('successful login', () => {
  it('a UTF-8 client signs in with a non-ASCII password; the same body in Latin-1 is a 400 and no strike', async () => {
    const password = 'contraseña 12345 ₱';
    const username = nextName('utf');
    await seedOperator(username, { password });
    const send = (body: Buffer) =>
      fetch(`${api.base}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
    const text = JSON.stringify({ username, password });
    expect((await send(Buffer.from(text, 'utf8'))).status).toBe(200);

    const attempts = () => rows('SELECT count(*)::int AS n FROM login_attempts');
    const before = await attempts();
    const latin1 = await send(Buffer.from(text.replace('₱', '?'), 'latin1'));
    expect(latin1.status).toBe(400);
    expect(await latin1.json()).toMatchObject({ code: 'bad_request' });
    expect(await attempts()).toEqual(before);
    expect(api.capture.text).not.toContain('contrase');
  });

  it('answers with the contract shape, sets the refresh cookie and no refresh token in the body', async () => {
    const res = await login(api, 'maria.santos', PASSWORD, { deviceLabel: 'Chrome on front desk' });
    expect(res.status).toBe(200);
    expect(schema('LoginResponse')(res.json)).toBe(true);
    expect(res.json).not.toHaveProperty('refreshToken');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('pragma')).toBe('no-cache');
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(
      /^__Secure-club_refresh=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Strict; Path=\/api\/v1\/auth$/,
    );
    expect(cookie).not.toMatch(/Domain/i);
    const operator = res.json.operator;
    expect(operator).toMatchObject({
      id: mariaId,
      username: 'maria.santos',
      mustChangePassword: false,
      organization: { name: 'Pixel Arena', currency: 'PHP', timeZone: 'Asia/Manila' },
    });
    expect(operator.branches.map((b) => b.code)).toEqual(['QC']);
    expect(operator.permissions).toEqual([
      { permission: 'mobile.use', allBranches: false, branchIds: [branchId] },
      { permission: 'sales.create', allBranches: false, branchIds: [branchId] },
    ]);
    expect(JSON.stringify(res.json)).not.toMatch(/argon2|passwordHash|password_hash/i);
  });

  it('stores one session row per login with the SHA-256 of the refresh token and nothing else', async () => {
    const res = await login(api, 'maria.santos', PASSWORD, { deviceLabel: 'Safari' });
    const sessionId = res.json.operator.sessionId;
    const refresh = /club_refresh=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1] ?? '';
    const [session] = await rows('SELECT * FROM operator_sessions WHERE id = $1', [sessionId]);
    expect(session).toMatchObject({
      operator_id: mariaId,
      app: 'manager_web',
      device_label: 'Safari',
      refresh_token_hash: sha256(refresh),
      revoked_at: null,
    });
    const created = (session!.created_at as Date).getTime();
    expect((session!.absolute_expires_at as Date).getTime() - created).toBe(30 * 24 * 3600 * 1000);
    expect((session!.expires_at as Date).getTime() - created).toBe(7 * 24 * 3600 * 1000);
    // The token itself is stored nowhere: not in the sessions, the attempts or the audit log.
    for (const table of ['operator_sessions', 'login_attempts', 'audit_log']) {
      const dump = await rows(`SELECT t::text AS row FROM ${table} t`);
      expect(JSON.stringify(dump)).not.toContain(refresh);
      expect(JSON.stringify(dump)).not.toContain(res.json.accessToken);
      expect(JSON.stringify(dump)).not.toContain(PASSWORD);
    }
  });

  it('signs an access token that names the session, the operator and auth_version', async () => {
    const res = await login(api, 'MARIA.Santos');
    const claims = api.tokens.verify(res.json.accessToken, new Date());
    const [operator] = await rows('SELECT auth_version FROM operators WHERE id = $1', [mariaId]);
    expect(claims).toMatchObject({
      sub: mariaId,
      sid: res.json.operator.sessionId,
      av: operator!.auth_version,
    });
    expect(claims?.scp).toBeUndefined();
    const lifetime = Date.parse(res.json.accessTokenExpiresAt) - (claims?.iat ?? 0) * 1000;
    expect(lifetime).toBe(900_000);
  });

  it('audits the success with the allow-listed fields only, and logs no secret', async () => {
    const res = await login(api, 'maria.santos', PASSWORD, { deviceLabel: 'Audit browser' });
    const sessionId = res.json.operator.sessionId;
    const [entry] = await rows(
      `SELECT * FROM audit_log WHERE action = 'operator.login_succeeded' AND changes->'sessionId'->>'new' = $1`,
      [sessionId],
    );
    expect(entry).toMatchObject({
      actor_type: 'operator',
      actor_id: mariaId,
      entity_type: 'operator',
      entity_id: mariaId,
      app: 'manager_web',
    });
    expect(entry!.changes).toEqual({
      sessionId: { new: sessionId },
      app: { new: 'manager_web' },
      deviceLabel: { new: 'Audit browser' },
    });
    const log = api.capture.text;
    for (const secret of [PASSWORD, res.json.accessToken, 'argon2id']) {
      expect(log).not.toContain(secret);
    }
    const refresh = /club_refresh=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1] ?? '';
    expect(log).not.toContain(refresh);
  });

  it('gives the Owner every permission of the catalogue, for all branches', async () => {
    const res = await login(api, 'owner.one');
    const permissions = res.json.operator.permissions as {
      permission: string;
      allBranches: boolean;
    }[];
    expect(permissions.length).toBeGreaterThan(50);
    expect(permissions.every((p) => p.allBranches)).toBe(true);
    expect(permissions.map((p) => p.permission)).toContain('operators.manage');
  });
});

describe('mobile login', () => {
  it('returns the refresh token in the body, for an operator with mobile.use', async () => {
    const res = await post(api, '/auth/mobile/login', {
      username: 'maria.santos',
      password: PASSWORD,
      deviceLabel: 'Pixel 9',
    });
    expect(res.status).toBe(200);
    expect(schema('MobileLoginResponse')(res.json)).toBe(true);
    expect(res.headers.get('set-cookie')).toBeNull();
    const [session] = await rows(
      'SELECT app, refresh_token_hash FROM operator_sessions WHERE id = $1',
      [res.json.operator.sessionId],
    );
    expect(session).toMatchObject({
      app: 'manager_mobile',
      refresh_token_hash: sha256(res.json.refreshToken),
    });
  });

  it('answers 403 forbidden without mobile.use, only after the password was right, and makes no session', async () => {
    const plain = await seedOperator(nextName('nomobile'));
    const before = await rows(
      'SELECT count(*)::int AS n FROM operator_sessions WHERE operator_id = $1',
      [plain.id],
    );
    const ok = await post(api, '/auth/mobile/login', {
      username: plain.username,
      password: PASSWORD,
    });
    expect(ok.status).toBe(403);
    expect(ok.json.code).toBe('forbidden');
    const wrong = await post(api, '/auth/mobile/login', {
      username: plain.username,
      password: 'wrong password!',
    });
    expect(wrong.status).toBe(401);
    const after = await rows(
      'SELECT count(*)::int AS n FROM operator_sessions WHERE operator_id = $1',
      [plain.id],
    );
    expect(after).toEqual(before);
  });
});

describe('one answer for every failure (rule 10, criterion 2)', () => {
  it('gives the same status, code and body for unknown user, wrong password, disabled and expired', async () => {
    const disabled = await seedOperator(nextName('off'), { status: 'disabled' });
    const expired = await seedOperator(nextName('exp'), {
      mustChange: true,
      mustChangeBy: '2020-01-01T00:00:00Z',
    });
    const answers = [
      await login(api, nextName('nobody')),
      await login(api, 'maria.santos', 'a wrong password'),
      await login(api, disabled.username),
      await login(api, expired.username),
    ];
    for (const a of answers) {
      expect(a.status).toBe(401);
      expect(a.text).toBe(answers[0]!.text);
      expect(a.headers.get('content-type')).toBe(answers[0]!.headers.get('content-type'));
      expect(a.headers.get('set-cookie')).toBeNull();
      expect(schema('Problem')(a.json)).toBe(true);
    }
    expect(answers[0]!.json).toMatchObject({ status: 401, code: 'invalid_credentials' });
    for (const o of [disabled, expired]) {
      expect(
        await rows(
          'SELECT 1 FROM operator_sessions WHERE operator_id = (SELECT id FROM operators WHERE username = $1)',
          [o.username],
        ),
      ).toHaveLength(0);
    }
  });

  it('takes about the same time for unknown, wrong password and disabled (statistical, loose)', async () => {
    const disabled = await seedOperator(nextName('timingoff'), { status: 'disabled' });
    const known = await seedOperator(nextName('timingknown'));
    const time = async (username: string, password: string) => {
      const samples: number[] = [];
      for (let i = 0; i < 9; i++) {
        const start = performance.now();
        await expect(
          api.logins.login({ username, password, app: 'manager_web', ip: freshIp() }),
        ).rejects.toMatchObject({ code: 'invalid_credentials' });
        samples.push(performance.now() - start);
      }
      return samples.sort((a, b) => a - b)[4]!;
    };
    const unknown = await time(nextName('ghost'), PASSWORD);
    const wrong = await time(known.username, 'not the password');
    const off = await time(disabled.username, PASSWORD);
    // A skipped hash would cost a few milliseconds against tens; the real spread is far inside 3x.
    const fastest = Math.min(unknown, wrong, off);
    const slowest = Math.max(unknown, wrong, off);
    expect(unknown).toBeGreaterThan(wrong * 0.4);
    expect(off).toBeGreaterThan(wrong * 0.4);
    expect(slowest / fastest).toBeLessThan(3);
  });

  it('records a failure for unknown names in login_attempts only, never in the audit log', async () => {
    const ghost = nextName('phantom');
    const auditBefore = await rows('SELECT count(*)::int AS n FROM audit_log');
    const attemptsBefore = await rows(
      'SELECT count(*)::int AS n FROM login_attempts WHERE NOT succeeded',
    );
    await login(api, ghost);
    expect(await rows('SELECT count(*)::int AS n FROM audit_log')).toEqual(auditBefore);
    const after = await rows('SELECT count(*)::int AS n FROM login_attempts WHERE NOT succeeded');
    expect((after[0]!.n as number) - (attemptsBefore[0]!.n as number)).toBe(1);
    // The name is stored only as a keyed hash.
    const dump = JSON.stringify(await rows('SELECT t::text FROM login_attempts t'));
    expect(dump).not.toContain(ghost);
    expect(api.capture.text).not.toContain(ghost);
  });

  it('audits a failed login of an existing operator, with the cause', async () => {
    const who = await seedOperator(nextName('audited'));
    await login(api, who.username, 'not the password');
    const [entry] = await rows(
      `SELECT * FROM audit_log WHERE action = 'operator.login_failed' AND entity_id = $1`,
      [who.id],
    );
    expect(entry).toMatchObject({ actor_type: 'system', actor_id: null });
    expect(entry!.changes).toEqual({
      cause: { new: 'wrong_password' },
      attemptCount: { new: 1 },
      app: { new: 'manager_web' },
    });
  });
});

describe('accounts that cannot sign in (criterion 4)', () => {
  it('refuses a disabled operator even with the right password', async () => {
    const off = await seedOperator(nextName('disabled'), { status: 'disabled', set: 'front' });
    const res = await login(api, off.username);
    expect(res.status).toBe(401);
    expect(
      await rows('SELECT 1 FROM operator_sessions WHERE operator_id = $1', [off.id]),
    ).toHaveLength(0);
  });

  it('lets an operator who must change the password sign in with a limited token that only changes it', async () => {
    const temp = await seedOperator(nextName('temp'), {
      password: 'temporary-password-1',
      mustChange: true,
      set: 'front',
    });
    const other = await login(api, temp.username, 'temporary-password-1');
    const res = await login(api, temp.username, 'temporary-password-1');
    expect(res.status).toBe(200);
    expect(res.json.operator.mustChangePassword).toBe(true);
    const token = res.json.accessToken;
    expect(api.tokens.verify(token, new Date())?.scp).toBe('password_change');
    const change = (body: object, auth: string | null = `Bearer ${token}`) =>
      post(api, '/auth/change-password', body, auth === null ? {} : { authorization: auth });

    // Not signed in, or a bad token: 401.
    expect((await change({ currentPassword: 'x', newPassword: NEW_PASSWORD }, null)).status).toBe(
      401,
    );
    expect(
      (await change({ currentPassword: 'x', newPassword: NEW_PASSWORD }, `Bearer ${token}x`))
        .status,
    ).toBe(401);
    // Wrong current password: 403 current_password_incorrect, not 401.
    const wrong = await change({ currentPassword: 'wrong wrong wrong', newPassword: NEW_PASSWORD });
    expect(wrong.status).toBe(403);
    expect(wrong.json.code).toBe('current_password_incorrect');
    // A weak or unchanged new password: 422 with a field code.
    const weak = await change({ currentPassword: 'temporary-password-1', newPassword: 'short' });
    expect(weak.status).toBe(422);
    expect(weak.json.errors).toEqual([{ pointer: '/newPassword', code: 'password_too_weak' }]);
    const same = await change({
      currentPassword: 'temporary-password-1',
      newPassword: 'temporary-password-1',
    });
    expect(same.json.errors).toEqual([{ pointer: '/newPassword', code: 'password_unchanged' }]);
    // Unknown field: 400.
    const extra = await change({ currentPassword: 'x', newPassword: NEW_PASSWORD, admin: true });
    expect(extra.status).toBe(400);

    const ok = await change({ currentPassword: 'temporary-password-1', newPassword: NEW_PASSWORD });
    expect(ok.status).toBe(204);
    const [operator] = await rows(
      'SELECT must_change_password, must_change_by FROM operators WHERE id = $1',
      [temp.id],
    );
    expect(operator).toMatchObject({ must_change_password: false, must_change_by: null });
    const sessions = await rows(
      'SELECT id, revoked_at, revoked_reason FROM operator_sessions WHERE operator_id = $1',
      [temp.id],
    );
    const mine = sessions.find((s) => s.id === res.json.operator.sessionId);
    const others = sessions.find((s) => s.id === other.json.operator.sessionId);
    expect(mine?.revoked_at).toBeNull();
    expect(others?.revoked_reason).toBe('password_changed');
    // auth_version rose: the old token no longer works and a new sign-in is needed (or a refresh, P1-15).
    expect(
      (await change({ currentPassword: NEW_PASSWORD, newPassword: 'yet another passphrase 3' }))
        .status,
    ).toBe(401);
    expect((await login(api, temp.username, 'temporary-password-1')).status).toBe(401);
    const again = await login(api, temp.username, NEW_PASSWORD);
    expect(again.status).toBe(200);
    expect(again.json.operator.mustChangePassword).toBe(false);
    expect(api.tokens.verify(again.json.accessToken, new Date())?.scp).toBeUndefined();

    const [audit] = await rows(
      `SELECT * FROM audit_log WHERE action = 'operator.password_changed' AND entity_id = $1`,
      [temp.id],
    );
    expect(audit!.changes).toEqual({
      credentialChanged: { new: true },
      mustChangePassword: { old: true, new: false },
    });
    expect(JSON.stringify(audit)).not.toContain(NEW_PASSWORD);
    expect(api.capture.text).not.toContain(NEW_PASSWORD);
    expect(api.capture.text).not.toContain('temporary-password-1');
  });

  it('ends the session after 5 wrong current passwords and keeps counting per operator', async () => {
    const who = await seedOperator(nextName('guessing'), { set: 'front' });
    const res = await login(api, who.username);
    const auth = { authorization: `Bearer ${res.json.accessToken}` };
    for (let i = 0; i < 5; i++) {
      const wrong = await post(
        api,
        '/auth/change-password',
        { currentPassword: 'wrong wrong wrong', newPassword: NEW_PASSWORD },
        auth,
      );
      expect(wrong.json.code).toBe('current_password_incorrect');
    }
    const [session] = await rows('SELECT revoked_reason FROM operator_sessions WHERE id = $1', [
      res.json.operator.sessionId,
    ]);
    expect(session!.revoked_reason).toBe('password_change_failures');
    const next = await post(
      api,
      '/auth/change-password',
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      auth,
    );
    expect(next.status).toBe(401);
    // A fresh session of the same operator is still slowed down: 429 with Retry-After.
    const fresh = await login(api, who.username);
    const blocked = await post(
      api,
      '/auth/change-password',
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      { authorization: `Bearer ${fresh.json.accessToken}` },
    );
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });

  it('refuses a change-password after the temporary password expired (the guard answers 403)', async () => {
    const who = await seedOperator(nextName('late'), {
      mustChange: true,
      mustChangeBy: new Date(Date.now() + 2000).toISOString(),
    });
    const res = await login(api, who.username);
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 2200));
    const late = await post(
      api,
      '/auth/change-password',
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      { authorization: `Bearer ${res.json.accessToken}` },
    );
    expect(late.status).toBe(403);
    expect(late.json.code).toBe('temporary_password_expired');
    // Nothing was changed, and the account cannot sign in again.
    const [stored] = await rows('SELECT must_change_password FROM operators WHERE id = $1', [
      who.id,
    ]);
    expect(stored!.must_change_password).toBe(true);
    expect((await login(api, who.username)).status).toBe(401);
  });

  // Replaces the session assertion of the test above: since P1-16 the guard answers 403 before the
  // service runs, so the service's own end-of-session is tested where it still applies, a request
  // that passed the guard just before the deadline.
  it('ends the session when the temporary password expires between the guard and the service', async () => {
    const who = await seedOperator(nextName('latesvc'), {
      mustChange: true,
      mustChangeBy: new Date(Date.now() + 2000).toISOString(),
    });
    const res = await login(api, who.username);
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 2200));
    const [row] = await rows('SELECT auth_version FROM operators WHERE id = $1', [who.id]);
    await expect(
      api.app.get(ChangePasswordService).changePassword({
        operatorId: who.id,
        sessionId: res.json.operator.sessionId,
        authVersion: row!.auth_version as number,
        temporaryPasswordExpired: false,
        idempotencyKey: randomUUID(),
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD,
        ip: '127.0.0.1',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'temporary_password_expired' });
    const [session] = await rows('SELECT revoked_reason FROM operator_sessions WHERE id = $1', [
      res.json.operator.sessionId,
    ]);
    expect(session!.revoked_reason).toBe('temporary_password_expired');
  });
});

describe('throttling (criterion 3)', () => {
  it('refuses a (username, IP) pair after 5 failures, even with the right password, and blocks only that IP', async () => {
    const who = await seedOperator(nextName('target'), { set: 'front' });
    const attackerIp = freshIp();
    const attempt = (password: string, ip: string) =>
      api.logins.login({ username: who.username, password, app: 'manager_web', ip });
    for (let i = 0; i < 5; i++) {
      await expect(attempt('wrong password!', attackerIp)).rejects.toMatchObject({
        code: 'invalid_credentials',
      });
    }
    const verify = vi.spyOn(api.hasher, 'verify');
    const refused = await attempt(PASSWORD, attackerIp).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: 'rate_limited' });
    expect((refused as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(0);
    expect((refused as { retryAfterSeconds: number }).retryAfterSeconds).toBeLessThanOrEqual(30);
    // The IP check runs before any hashing.
    expect(verify).not.toHaveBeenCalled();
    verify.mockRestore();
    // A real operator on another address is not locked out by the stranger.
    const owner = await attempt(PASSWORD, freshIp());
    expect(owner.operator.id).toBe(who.id);
    // The fifth failure started the lock: audited once as a security event, nothing for refused tries.
    const throttled = await rows(
      `SELECT changes FROM audit_log WHERE action = 'operator.login_throttled' AND entity_id = $1`,
      [who.id],
    );
    expect(throttled).toHaveLength(1);
    expect(throttled[0]!.changes).toMatchObject({
      attemptCount: { new: 5 },
      waitSeconds: { new: 30 },
    });
    const failed = await rows(
      `SELECT 1 FROM audit_log WHERE action = 'operator.login_failed' AND entity_id = $1`,
      [who.id],
    );
    // Only the first failure of the window is audited; the other counts stay in login_attempts.
    expect(failed).toHaveLength(1);
  });

  it('answers 429 with Retry-After over HTTP, and the same shape as the contract example', async () => {
    const who = await seedOperator(nextName('http'));
    // All HTTP requests of the suite come from one address, so use a name nobody else uses.
    for (let i = 0; i < 5; i++)
      expect((await login(api, who.username, 'nope nope nope')).status).toBe(401);
    const res = await login(api, who.username);
    expect(res.status).toBe(429);
    expect(res.json).toMatchObject({ status: 429, code: 'rate_limited' });
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(schema('Problem')(res.json)).toBe(true);
  });

  it('keeps the limits in PostgreSQL: they survive a restart of the server', async () => {
    const who = await seedOperator(nextName('restart'));
    const ip = freshIp();
    for (let i = 0; i < 5; i++) {
      await api.logins
        .login({ username: who.username, password: 'wrong wrong wrong', app: 'manager_web', ip })
        .catch(() => undefined);
    }
    await stop(api);
    api = await startApp();
    await expect(
      api.logins.login({ username: who.username, password: PASSWORD, app: 'manager_web', ip }),
    ).rejects.toMatchObject({ code: 'rate_limited' });
    const n = (
      await rows(`SELECT count(*)::int AS n FROM login_attempts WHERE NOT succeeded AND ip = $1`, [
        ip,
      ])
    )[0]!.n as number;
    expect(n).toBe(5);
  });

  it('never hard-locks: a username or an IP over the delay band is only delayed, and a correct login works', async () => {
    const small = await startApp({
      AUTH_LOGIN_USER_MAX_FAILURES: '3',
      AUTH_LOGIN_IP_MAX_FAILURES: '4',
    });
    const victim = await seedOperator(nextName('delayed'), { set: 'front' });
    const bystander = await seedOperator(nextName('bystander'));
    // Many failures for one name from many addresses: the per-username band.
    for (let i = 0; i < 3; i++) {
      await small.logins
        .login({
          username: victim.username,
          password: 'wrong wrong wrong',
          app: 'manager_web',
          ip: freshIp(),
        })
        .catch(() => undefined);
    }
    sleeps.length = 0;
    const result = await small.logins.login({
      username: victim.username,
      password: PASSWORD,
      app: 'manager_web',
      ip: freshIp(),
    });
    expect(result.operator.id).toBe(victim.id);
    expect(sleeps).toEqual([5000]);

    // Many failures from one address for many names: the per-IP band delays, never refuses.
    const noisyIp = freshIp();
    for (let i = 0; i < 4; i++) {
      await small.logins
        .login({
          username: nextName('guess'),
          password: 'wrong wrong wrong',
          app: 'manager_web',
          ip: noisyIp,
        })
        .catch(() => undefined);
    }
    sleeps.length = 0;
    const fine = await small.logins.login({
      username: bystander.username,
      password: PASSWORD,
      app: 'manager_web',
      ip: noisyIp,
    });
    expect(fine.operator.id).toBe(bystander.id);
    expect(sleeps).toEqual([5000]);
    await stop(small);
  });

  it('lets the owner unlock a locked account for every address, audited with the reason', async () => {
    const who = await seedOperator(nextName('locked'), { set: 'front' });
    const ip = freshIp();
    const attempt = (password: string) =>
      api.logins.login({ username: who.username, password, app: 'manager_web', ip });
    for (let i = 0; i < 6; i++) await attempt('wrong wrong wrong').catch(() => undefined);
    await expect(attempt(PASSWORD)).rejects.toMatchObject({ code: 'rate_limited' });

    const unlock = (input: { actorOperatorId: string; targetOperatorId: string; reason: string }) =>
      api.database.withTransaction({ isolation: 'read committed' }, (tx) =>
        api.unlocks.unlockLoginIn(tx, { ...input, app: 'manager_web' }),
      );
    const plainOperator = await seedOperator(nextName('notowner'), { set: 'front' });
    await expect(
      unlock({
        actorOperatorId: plainOperator.id,
        targetOperatorId: who.id,
        reason: 'please',
      }),
    ).rejects.toMatchObject({ code: 'owner_required' });
    await expect(attempt(PASSWORD)).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(
      unlock({
        actorOperatorId: ownerId,
        targetOperatorId: randomUUID(),
        reason: 'x',
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      unlock({ actorOperatorId: ownerId, targetOperatorId: who.id, reason: '  ' }),
    ).rejects.toMatchObject({ code: 'validation_failed' });

    await unlock({
      actorOperatorId: ownerId,
      targetOperatorId: who.id,
      reason: 'Called the front desk',
    });
    expect((await attempt(PASSWORD)).operator.id).toBe(who.id);
    const [entry] = await rows(
      `SELECT * FROM audit_log WHERE action = 'operator.login_unlocked' AND entity_id = $1`,
      [who.id],
    );
    expect(entry).toMatchObject({
      actor_type: 'operator',
      actor_id: ownerId,
      reason: 'Called the front desk',
      changes: {},
    });
    // The counts start again: five more failures are needed to lock the pair a second time.
    for (let i = 0; i < 4; i++) await attempt('wrong wrong wrong').catch(() => undefined);
    expect((await attempt(PASSWORD)).operator.id).toBe(who.id);
  });

  it('does not let a burst of parallel guesses slip past the check made before hashing', async () => {
    const wide = await startApp({ AUTH_LOGIN_IP_MAX_IN_FLIGHT: '50' });
    const who = await seedOperator(nextName('burst'));
    const ip = freshIp();
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) =>
        wide.logins.login({
          username: who.username,
          password: `wrong wrong ${i}`,
          app: 'manager_web',
          ip,
        }),
      ),
    );
    const n = (
      await rows(`SELECT count(*)::int AS n FROM login_attempts WHERE NOT succeeded AND ip = $1`, [
        ip,
      ])
    )[0]!.n as number;
    // At most 5 failures are ever recorded for the pair; the rest were refused.
    expect(n).toBeLessThanOrEqual(5);
    const refused = results.filter(
      (r) => r.status === 'rejected' && (r.reason as { code?: string }).code === 'rate_limited',
    );
    expect(refused.length).toBeGreaterThanOrEqual(1);
    await stop(wide);
  });

  it('answers 429 at once when the hashing queue is full', async () => {
    const spy = vi.spyOn(api.hasher, 'verify').mockRejectedValueOnce(new QueueFullError());
    const res = await login(api, 'maria.santos', 'whatever password');
    spy.mockRestore();
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('1');
  });
});

describe('password hashing (criterion 1)', () => {
  it('stores Argon2id with its parameters in the hash string and upgrades an older hash at login', async () => {
    const old = await new PasswordHasher(
      { memoryKib: 16_384, timeCost: 2, parallelism: 1 },
      1,
      1,
    ).hash(PASSWORD);
    expect(old).toMatch(/\$m=16384,t=2,p=1\$/);
    const who = await seedOperator(nextName('rehash'), { hash: old, set: 'front' });
    const otherDevice = await login(api, who.username);
    expect(otherDevice.status).toBe(200);
    // The first login already upgraded the hash; make an old one again and log in a second time.
    const [first] = await rows('SELECT password_hash FROM operators WHERE id = $1', [who.id]);
    expect(first!.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);

    await asSuper((c) =>
      c.query('UPDATE operators SET password_hash = $2 WHERE id = $1', [who.id, old]),
    );
    const res = await login(api, who.username);
    expect(res.status).toBe(200);
    const [after] = await rows('SELECT password_hash, auth_version FROM operators WHERE id = $1', [
      who.id,
    ]);
    expect(after!.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    // The new session survives the upgrade and its token carries the raised auth_version.
    expect(api.tokens.verify(res.json.accessToken, new Date())?.av).toBe(after!.auth_version);
    const live = await rows(
      'SELECT id FROM operator_sessions WHERE operator_id = $1 AND revoked_at IS NULL',
      [who.id],
    );
    expect(live.map((s) => s.id)).toEqual([res.json.operator.sessionId]);
    expect((await login(api, who.username)).status).toBe(200);
  });

  it('does not touch the hash when the parameters are current', async () => {
    const who = await seedOperator(nextName('current'));
    const [before] = await rows('SELECT password_hash, auth_version FROM operators WHERE id = $1', [
      who.id,
    ]);
    await login(api, who.username);
    const [after] = await rows('SELECT password_hash, auth_version FROM operators WHERE id = $1', [
      who.id,
    ]);
    expect(after).toEqual(before);
  });
});

describe('input and errors at the boundary', () => {
  it('refuses unknown fields, bad usernames and long passwords without echoing them', async () => {
    const cases: [object, string][] = [
      [{ username: 'maria.santos', password: PASSWORD, admin: true }, '/admin'],
      [{ username: 'has space', password: PASSWORD }, '/username'],
      [{ username: 'maria.santos', password: 'x'.repeat(129) }, '/password'],
      [
        { username: 'maria.santos', password: PASSWORD, deviceLabel: 'bad\u0007label' },
        '/deviceLabel',
      ],
      [{ username: 'maria.santos' }, '/password'],
    ];
    for (const [body, pointer] of cases) {
      const res = await post(api, '/auth/login', body);
      expect(res.status).toBe(400);
      expect(res.json.code).toBe('validation_failed');
      expect(res.json.errors.map((e: { pointer: string }) => e.pointer)).toContain(pointer);
      expect(res.text).not.toContain(PASSWORD);
    }
  });

  it('maps a database failure to the problem format without SQL or values', async () => {
    const spy = vi
      .spyOn(api.database, 'withTransaction')
      .mockRejectedValueOnce(new DatabaseQueryError('57P01', undefined, 'operators'));
    const res = await login(api, 'maria.santos');
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(res.json).toMatchObject({ status: 500, code: 'internal_error' });
    expect(res.text).not.toMatch(/operators|57P01|SELECT/);
  });
});

describe('database rules that login relies on (README, rules for services)', () => {
  it('lets the application role neither write retired tokens nor delete attempts nor re-open a revoked session', async () => {
    const asApp = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.appUrl(), work);
    expect(
      await asApp((c) =>
        sqlStateOfFailure(
          c.query(
            `INSERT INTO operator_session_retired_tokens (token_hash, session_id) VALUES ($1, $2)`,
            [sha256('x'), randomUUID()],
          ),
        ),
      ),
    ).toBe('42501');
    expect(await asApp((c) => sqlStateOfFailure(c.query('DELETE FROM login_attempts')))).toBe(
      '42501',
    );
    const res = await login(api, 'maria.santos');
    await asSuper((c) =>
      c.query(
        `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'test' WHERE id = $1`,
        [res.json.operator.sessionId],
      ),
    );
    expect(
      await asApp((c) =>
        sqlStateOfFailure(
          c.query(
            `UPDATE operator_sessions SET revoked_at = NULL, revoked_reason = NULL WHERE id = $1`,
            [res.json.operator.sessionId],
          ),
        ),
      ),
    ).toBe('CG004');
  });

  it('refuses a session for an operator who is disabled between the password check and the insert', async () => {
    const who = await seedOperator(nextName('race'), { set: 'front' });
    // Disable after the lookup by wrapping the hasher: the check passes, the account then changes.
    const real = api.hasher.verify.bind(api.hasher);
    const spy = vi.spyOn(api.hasher, 'verify').mockImplementationOnce(async (hash, password) => {
      const ok = await real(hash, password);
      await asSuper((c) =>
        c.query(`UPDATE operators SET status = 'disabled' WHERE id = $1`, [who.id]),
      );
      return ok;
    });
    const res = await login(api, who.username);
    spy.mockRestore();
    expect(res.status).toBe(401);
    expect(
      await rows('SELECT 1 FROM operator_sessions WHERE operator_id = $1', [who.id]),
    ).toHaveLength(0);
  });
});

const attemptsFrom = async (ip: string) =>
  (await rows('SELECT count(*)::int AS n FROM login_attempts WHERE ip = $1', [ip]))[0]!.n as number;
const auditCount = async (where = 'true', values: unknown[] = []) =>
  (await rows(`SELECT count(*)::int AS n FROM audit_log WHERE ${where}`, values))[0]!.n as number;
const pending = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
};
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
};
const via = (r: Running, username: string, password: string, ip: string, app = 'manager_web') =>
  r.logins.login({ username, password, app: app as 'manager_web', ip });

describe('where the client address comes from (TRUST_PROXY)', () => {
  const spoofed = (r: Running, forwarded: string) =>
    fetch(`${r.base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': forwarded },
      body: JSON.stringify({ username: nextName('probe'), password: 'wrong password!' }),
    });

  it('uses the address of the peer, and ignores a spoofed X-Forwarded-For, when none is configured', async () => {
    const before = [await attemptsFrom('127.0.0.1'), await attemptsFrom('203.0.113.9')];
    const res = await spoofed(api, '203.0.113.9');
    expect(res.status).toBe(401);
    expect(await attemptsFrom('203.0.113.9')).toBe(before[1]);
    expect(await attemptsFrom('127.0.0.1')).toBeGreaterThan(before[0]!);
  });

  it('with one trusted hop, takes the address that the proxy saw (the rightmost)', async () => {
    const one = await startApp({ TRUST_PROXY: '1' });
    const real = await attemptsFrom('203.0.113.10');
    const fake = await attemptsFrom('198.51.100.77');
    await spoofed(one, '198.51.100.77, 203.0.113.10');
    expect(await attemptsFrom('203.0.113.10')).toBe(real + 1);
    expect(await attemptsFrom('198.51.100.77')).toBe(fake);
    await stop(one);
  });

  it('with two trusted hops, takes the one before them', async () => {
    const two = await startApp({ TRUST_PROXY: '2' });
    const real = await attemptsFrom('198.51.100.78');
    await spoofed(two, '198.51.100.78, 203.0.113.11');
    expect(await attemptsFrom('198.51.100.78')).toBe(real + 1);
    await stop(two);
  });
});

describe('floods (H3, M1)', () => {
  it('answers 429 at once when one address has too many logins in progress, without hashing', async () => {
    const small = await startApp({ AUTH_LOGIN_IP_MAX_IN_FLIGHT: '2' });
    const block = pending();
    const verify = vi
      .spyOn(small.hasher, 'verify')
      .mockImplementation(() => block.promise.then(() => false));
    const ip = freshIp();
    const first = via(small, nextName('a'), 'wrong password!', ip).catch((e: unknown) => e);
    const second = via(small, nextName('b'), 'wrong password!', ip).catch((e: unknown) => e);
    await until(() => verify.mock.calls.length === 2);
    await expect(via(small, nextName('c'), 'wrong password!', ip)).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfterSeconds: 1,
    });
    expect(verify).toHaveBeenCalledTimes(2);
    // Another address is not affected.
    const other = via(small, nextName('d'), 'wrong password!', freshIp()).catch((e: unknown) => e);
    await until(() => verify.mock.calls.length === 3);
    block.open();
    await Promise.all([first, second, other]);
    verify.mockRestore();
    await stop(small);
  });

  it('bounds the requests that sleep in a delay band, over all addresses', async () => {
    const small = await startApp({ AUTH_LOGIN_MAX_DELAYED: '1', AUTH_LOGIN_IP_MAX_FAILURES: '2' });
    const noisy = freshIp();
    for (let i = 0; i < 2; i++) {
      await via(small, nextName('n'), 'wrong password!', noisy).catch(() => undefined);
    }
    const hold = pending();
    sleepGate = hold.promise;
    sleeps.length = 0;
    const first = via(small, nextName('s'), 'wrong password!', noisy).catch((e: unknown) => e);
    await until(() => sleeps.length > 0);
    await expect(via(small, nextName('t'), 'wrong password!', noisy)).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfterSeconds: 5,
    });
    hold.open();
    sleepGate = undefined;
    await first;
    await stop(small);
  });

  it('refuses before hashing and writes no row once an address is far over its limit', async () => {
    const small = await startApp({
      AUTH_LOGIN_IP_MAX_FAILURES: '2',
      AUTH_LOGIN_IP_REFUSE_MULTIPLIER: '2',
    });
    const noisy = freshIp();
    for (let i = 0; i < 4; i++) {
      await via(small, nextName('f'), 'wrong password!', noisy).catch(() => undefined);
    }
    const rowsBefore = await attemptsFrom(noisy);
    const auditBefore = await auditCount();
    const verify = vi.spyOn(small.hasher, 'verify');
    await expect(via(small, 'maria.santos', PASSWORD, noisy)).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfterSeconds: 60,
    });
    expect(verify).not.toHaveBeenCalled();
    verify.mockRestore();
    expect(await attemptsFrom(noisy)).toBe(rowsBefore);
    expect(await auditCount()).toBe(auditBefore);
    await stop(small);
  });

  it('does not grow the audit log with unknown names, and audits one failure per window per operator', async () => {
    const before = await auditCount();
    const ip = freshIp();
    for (let i = 0; i < 12; i++) {
      await via(api, nextName('ghost'), 'wrong password!', ip).catch(() => undefined);
    }
    expect(await auditCount()).toBe(before);
    const who = await seedOperator(nextName('quiet'));
    const other = freshIp();
    for (let i = 0; i < 4; i++) {
      await via(api, who.username, 'wrong password!', other).catch(() => undefined);
    }
    expect(await auditCount(`action = 'operator.login_failed' AND entity_id = $1`, [who.id])).toBe(
      1,
    );
  });

  it('signals the first trip of the per-username band once per window', async () => {
    const small = await startApp({ AUTH_LOGIN_USER_MAX_FAILURES: '3' });
    const who = await seedOperator(nextName('sprayed'));
    for (let i = 0; i < 5; i++) {
      await via(small, who.username, 'wrong password!', freshIp()).catch(() => undefined);
    }
    expect(
      await auditCount(`action = 'operator.login_throttle_user_band_tripped' AND entity_id = $1`, [
        who.id,
      ]),
    ).toBe(1);
    expect(
      small.capture.lines.filter((l) => l.event === 'login_throttle_user_band_tripped'),
    ).toHaveLength(1);
    await stop(small);
  });

  it('signals an attack that resumes after an unlock again, once', async () => {
    const small = await startApp({ AUTH_LOGIN_USER_MAX_FAILURES: '3' });
    const who = await seedOperator(nextName('resumed'));
    const attack = async () => {
      for (let i = 0; i < 5; i++) {
        await via(small, who.username, 'wrong password!', freshIp()).catch(() => undefined);
      }
    };
    const trips = () =>
      auditCount(`action = 'operator.login_throttle_user_band_tripped' AND entity_id = $1`, [
        who.id,
      ]);
    const warnings = () =>
      small.capture.lines.filter((l) => l.event === 'login_throttle_user_band_tripped').length;
    await attack();
    expect([await trips(), warnings()]).toEqual([1, 1]);
    await small.database.withTransaction({ isolation: 'read committed' }, (tx) =>
      small.unlocks.unlockLoginIn(tx, {
        actorOperatorId: ownerId,
        targetOperatorId: who.id,
        reason: 'x',
        app: 'manager_web',
      }),
    );
    await attack();
    expect([await trips(), warnings()]).toEqual([2, 2]);
    await stop(small);
  });
});

describe('failure counting survives a failing audit (M4)', () => {
  it('keeps the strike and gives the same answer when the audit write throws', async () => {
    const broken = await startApp();
    // The real audit service fails, and (as in production) poisons the transaction it was given.
    const real = broken.app.get(AuditService);
    const original = real.record.bind(real);
    vi.spyOn(real, 'record').mockImplementation(async (tx, context, entry) => {
      if (entry.action.startsWith('operator.login_')) {
        await original(tx, context, { ...entry, action: 'no.such_action' }).catch(() => undefined);
        throw new Error('audit is down: secret-detail');
      }
      return original(tx, context, entry);
    });
    const who = await seedOperator(nextName('auditdown'));
    const answers: string[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await login(broken, who.username, 'wrong password!');
      answers.push(res.text);
      expect(res.status).toBe(401);
    }
    expect(new Set(answers).size).toBe(1);
    const unknown = await login(broken, nextName('ghost'), 'wrong password!');
    expect(unknown.text).toBe(answers[0]);
    // All five strikes are stored, so the pair is locked although no audit entry could be written.
    expect((await login(broken, who.username)).status).toBe(429);
    expect(await auditCount('entity_id = $1', [who.id])).toBe(0);
    expect(broken.capture.text).toContain('audit_failed');
    expect(broken.capture.text).not.toContain('secret-detail');
    await stop(broken);
  });
});

describe('the hash upgrade never harms a login (M2, M3)', () => {
  const weakHash = () =>
    new PasswordHasher({ memoryKib: 16_384, timeCost: 2, parallelism: 1 }, 1, 1).hash(PASSWORD);
  const storedHash = async (id: string) =>
    (await rows('SELECT password_hash FROM operators WHERE id = $1', [id]))[0]!
      .password_hash as string;

  it('still signs in when no hash slot is free for the upgrade, and leaves the hash alone', async () => {
    const old = await weakHash();
    const who = await seedOperator(nextName('busy'), { hash: old });
    const spy = vi.spyOn(api.hasher, 'tryHash').mockResolvedValueOnce(undefined);
    const res = await login(api, who.username);
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(await storedHash(who.id)).toBe(old);
  });

  it('lets two simultaneous logins on an old hash both succeed, and upgrades the hash once', async () => {
    const wide = await startApp({ AUTH_LOGIN_IP_MAX_IN_FLIGHT: '10' });
    const who = await seedOperator(nextName('twice'), { hash: await weakHash(), set: 'front' });
    const results = await Promise.all([
      via(wide, who.username, PASSWORD, freshIp()),
      via(wide, who.username, PASSWORD, freshIp()),
    ]);
    expect(results).toHaveLength(2);
    expect(await storedHash(who.id)).toMatch(/\$m=19456,t=2,p=1\$/);
    // A legitimate login is never a failure: no strike, no failure audit.
    expect(
      await auditCount(
        `action IN ('operator.login_failed', 'operator.login_throttled') AND entity_id = $1`,
        [who.id],
      ),
    ).toBe(0);
    await stop(wide);
  });

  it('does not downgrade a stronger stored hash', async () => {
    const strong = await new PasswordHasher(
      { memoryKib: 19_456, timeCost: 4, parallelism: 1 },
      1,
      1,
    ).hash(PASSWORD);
    const who = await seedOperator(nextName('strong'), { hash: strong });
    expect((await login(api, who.username)).status).toBe(200);
    expect(await storedHash(who.id)).toBe(strong);
  });
});

describe('review items', () => {
  it('audits a correct password without mobile.use on the mobile login, and makes no session', async () => {
    const plain = await seedOperator(nextName('nomobile2'));
    const res = await post(api, '/auth/mobile/login', {
      username: plain.username,
      password: PASSWORD,
    });
    expect(res.status).toBe(403);
    const [entry] = await rows(
      `SELECT changes FROM audit_log WHERE action = 'operator.login_failed' AND entity_id = $1`,
      [plain.id],
    );
    expect(entry!.changes).toMatchObject({ cause: { new: 'mobile_not_permitted' } });
    expect(
      await rows('SELECT 1 FROM operator_sessions WHERE operator_id = $1', [plain.id]),
    ).toHaveLength(0);
  });

  it('checks the password exactly once, against the dummy hash, for unknown, disabled and expired accounts', async () => {
    const off = await seedOperator(nextName('once'), { status: 'disabled' });
    const expired = await seedOperator(nextName('onceexp'), {
      mustChange: true,
      mustChangeBy: '2020-01-01T00:00:00Z',
    });
    const dummy = api.hasher.dummyHash();
    for (const name of [nextName('ghost'), off.username, expired.username]) {
      const verify = vi.spyOn(api.hasher, 'verify');
      await via(api, name, PASSWORD, freshIp()).catch(() => undefined);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(verify.mock.calls[0]![0]).toBe(dummy);
      verify.mockRestore();
    }
  });

  it('requires the Idempotency-Key header on change-password, as a lower-case UUID', async () => {
    const who = await seedOperator(nextName('idem'), { set: 'front' });
    const res = await login(api, who.username);
    const auth = { authorization: `Bearer ${res.json.accessToken}` };
    const body = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
    const missing = await post(api, '/auth/change-password', body, {
      ...auth,
      'idempotency-key': 'omit',
    });
    expect(missing.status).toBe(400);
    expect(missing.json.code).toBe('idempotency_key_missing');
    const bad = await post(api, '/auth/change-password', body, {
      ...auth,
      'idempotency-key': 'NOT-A-UUID',
    });
    expect(bad.status).toBe(400);
    expect(bad.json.code).toBe('bad_request');
  });

  it('keeps at most N live sessions per operator and ends the oldest with reason session_limit', async () => {
    const small = await startApp({
      AUTH_MAX_SESSIONS_PER_OPERATOR: '3',
      AUTH_LOGIN_IP_MAX_IN_FLIGHT: '10',
    });
    const who = await seedOperator(nextName('many'), { set: 'front' });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push((await via(small, who.username, PASSWORD, freshIp())).operator.sessionId);
      await new Promise((r) => setTimeout(r, 5));
    }
    const sessions = await rows(
      'SELECT id, revoked_reason FROM operator_sessions WHERE operator_id = $1',
      [who.id],
    );
    const live = sessions.filter((s) => s.revoked_reason === null).map((s) => s.id as string);
    expect(live.sort()).toEqual(ids.slice(2).sort());
    expect(sessions.filter((s) => s.revoked_reason === 'session_limit')).toHaveLength(2);
    await stop(small);
  });
});

describe('re-audit round', () => {
  it('serves a correct login in a full delay band: delayed or served, never refused (M-A)', async () => {
    const small = await startApp({
      AUTH_LOGIN_USER_MAX_FAILURES: '3',
      AUTH_LOGIN_MAX_DELAYED: '1',
      AUTH_LOGIN_IP_MAX_DELAYED: '1',
    });
    const victim = await seedOperator(nextName('crowded'), { set: 'front' });
    const attackers = [freshIp(), freshIp(), freshIp()];
    for (const ip of attackers) {
      await via(small, victim.username, 'wrong password!', ip).catch(() => undefined);
    }
    const hold = pending();
    sleepGate = hold.promise;
    sleeps.length = 0;
    // One attacker sleeps in the band and fills the global cap.
    const asleep = via(small, victim.username, 'wrong password!', attackers[0]!).catch(
      (e: unknown) => e,
    );
    await until(() => sleeps.length === 1);
    // Another attacker (it has failures) is refused, not queued.
    await expect(
      via(small, victim.username, 'wrong password!', attackers[1]!),
    ).rejects.toMatchObject({ code: 'rate_limited' });
    // The same attacker address is over its own cap: refused too.
    await expect(
      via(small, victim.username, 'wrong password!', attackers[0]!),
    ).rejects.toMatchObject({ code: 'rate_limited' });
    // The real operator, from an address without failures, is served with no delay.
    const real = await via(small, victim.username, PASSWORD, freshIp());
    expect(real.operator.id).toBe(victim.id);
    expect(sleeps).toHaveLength(1);
    hold.open();
    sleepGate = undefined;
    await asleep;
    await stop(small);
  });

  it('writes at most the cap of audit rows for 50 fresh IPv4 and IPv6 pairs against one operator (M-B)', async () => {
    const who = await seedOperator(nextName('sprayedaudit'));
    for (let i = 0; i < 50; i++) {
      const ip = i % 2 === 0 ? `203.0.113.${i + 1}` : `2001:db8:${i}::${i}`;
      await via(api, who.username, 'wrong password!', ip).catch(() => undefined);
    }
    expect(await auditCount(`action = 'operator.login_failed' AND entity_id = $1`, [who.id])).toBe(
      5,
    );
    // 50 failures reached the per-username band: one trip event, not more.
    expect(
      await auditCount(`action = 'operator.login_throttle_user_band_tripped' AND entity_id = $1`, [
        who.id,
      ]),
    ).toBe(1);
    // The detail is in login_attempts.
    const total = await rows(
      `SELECT count(*)::int AS n FROM login_attempts WHERE NOT succeeded AND ip IN
        (SELECT unnest($1::inet[]))`,
      [['203.0.113.1', '203.0.113.3', '2001:db8:1::']],
    );
    expect(total[0]!.n).toBe(3);
  });

  it('rejects a login when the password was replaced between the check and the transaction, and counts it (L-1)', async () => {
    const who = await seedOperator(nextName('swapped'), { set: 'front' });
    const otherHash = await api.hasher.hash('a completely different one');
    const real = api.hasher.verify.bind(api.hasher);
    const spy = vi.spyOn(api.hasher, 'verify').mockImplementationOnce(async (hash, password) => {
      const ok = await real(hash, password);
      await asSuper((c) =>
        c.query('UPDATE operators SET password_hash = $2 WHERE id = $1', [who.id, otherHash]),
      );
      return ok;
    });
    const ip = freshIp();
    await expect(via(api, who.username, PASSWORD, ip)).rejects.toMatchObject({
      code: 'invalid_credentials',
    });
    spy.mockRestore();
    expect(
      await rows('SELECT 1 FROM operator_sessions WHERE operator_id = $1', [who.id]),
    ).toHaveLength(0);
    expect(
      (
        await rows(
          'SELECT count(*)::int AS n FROM login_attempts WHERE NOT succeeded AND ip = $1',
          [ip],
        )
      )[0]!.n,
    ).toBe(1);
  });

  it('leaves at most the cap of live sessions when many logins race (L-4)', async () => {
    const wide = await startApp({
      AUTH_MAX_SESSIONS_PER_OPERATOR: '3',
      AUTH_LOGIN_IP_MAX_IN_FLIGHT: '20',
    });
    const who = await seedOperator(nextName('race'), { set: 'front' });
    const results = await Promise.all(
      Array.from({ length: 8 }, () => via(wide, who.username, PASSWORD, freshIp())),
    );
    expect(results).toHaveLength(8);
    const live = await rows(
      'SELECT id FROM operator_sessions WHERE operator_id = $1 AND revoked_at IS NULL',
      [who.id],
    );
    expect(live.length).toBeLessThanOrEqual(3);
    expect(live.length).toBeGreaterThan(0);
    await stop(wide);
  });

  it('upgrades hashes under concurrent logins without a deadlock or retry (L-10)', async () => {
    const wide = await startApp({ AUTH_LOGIN_IP_MAX_IN_FLIGHT: '20' });
    const old = await new PasswordHasher(
      { memoryKib: 16_384, timeCost: 2, parallelism: 1 },
      1,
      1,
    ).hash(PASSWORD);
    const who = await seedOperator(nextName('deadlock'), { hash: old, set: 'front' });
    for (let round = 0; round < 5; round++) {
      await asSuper((c) =>
        c.query('UPDATE operators SET password_hash = $2 WHERE id = $1', [who.id, old]),
      );
      const done = await Promise.all(
        Array.from({ length: 3 }, () => via(wide, who.username, PASSWORD, freshIp())),
      );
      expect(done).toHaveLength(3);
    }
    // A share lock followed by an update would deadlock (40P01) and be retried: that is logged.
    expect(wide.capture.text).not.toContain('transaction conflict');
    await stop(wide);
  });
});

describe('merge with P1-11, P1-12 and P1-16: the guard, the principal source and the audit service', () => {
  const change = (token: string, body: object, key: string = randomUUID()) =>
    post(api, '/auth/change-password', body, {
      authorization: `Bearer ${token}`,
      'idempotency-key': key,
    });

  it('login and mobile login are public; change-password needs a token (the guard denies by default)', async () => {
    const who = await seedOperator(nextName('pub'), { set: 'front' });
    expect((await login(api, who.username)).status).toBe(200);
    const none = await post(api, '/auth/change-password', {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(none.status).toBe(401);
  });

  it('answers 401 for a token with a wrong signature, audience or expiry', async () => {
    const who = await seedOperator(nextName('badtoken'), { set: 'front' });
    const res = await login(api, who.username);
    const claims = { sub: who.id, sid: res.json.operator.sessionId, av: 1 };
    const foreign = new AccessTokenService(
      loadAuthConfig({ ...authEnv, AUTH_JWT_SIGNING_KEY: KEY_C }).jwtKey,
      loadAuthConfig(authEnv).jwtKeyId,
      900,
    );
    const body = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
    expect((await change(foreign.sign(claims, new Date()).token, body)).status).toBe(401);
    expect(
      (await change(api.tokens.sign(claims, new Date(Date.now() - 3600_000)).token, body)).status,
    ).toBe(401);
    // Wrong audience: same key, same layout, other audience.
    const [h, p, s] = res.json.accessToken.split('.') as [string, string, string];
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as object;
    const forged = `${h}.${Buffer.from(JSON.stringify({ ...payload, aud: 'customer' })).toString('base64url')}.${s}`;
    expect((await change(forged, body)).status).toBe(401);
    // The identity comes from the token only: a header naming another operator changes nothing.
    const other = await seedOperator(nextName('other'), { set: 'front' });
    const spoofed = await post(api, '/auth/change-password', body, {
      authorization: 'Bearer nonsense',
      'x-operator-id': other.id,
    });
    expect(spoofed.status).toBe(401);
  });

  it('answers 401 for a revoked session and for a stale auth_version', async () => {
    const who = await seedOperator(nextName('stale'), { set: 'front' });
    const revoked = await login(api, who.username);
    const stale = await login(api, who.username);
    const body = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
    await asSuper((c) =>
      c.query(
        `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'test' WHERE id = $1`,
        [revoked.json.operator.sessionId],
      ),
    );
    expect((await change(revoked.json.accessToken, body)).status).toBe(401);
    await asSuper((c) =>
      c.query('UPDATE operators SET auth_version = auth_version + 1 WHERE id = $1', [who.id]),
    );
    expect((await change(stale.json.accessToken, body)).status).toBe(401);
  });

  it('answers 401 for a disabled operator', async () => {
    // An expired session cannot be made here (the database never moves expiry backwards); the guard's
    // expiry check is tested in permissions.int.test.ts.
    const who = await seedOperator(nextName('gone'), { set: 'front' });
    const live = await login(api, who.username);
    const body = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
    await asSuper((c) =>
      c.query(`UPDATE operators SET status = 'disabled' WHERE id = $1`, [who.id]),
    );
    expect((await change(live.json.accessToken, body)).status).toBe(401);
  });

  it('stores the change-password key without a response body or a password, and replays a duplicate', async () => {
    const who = await seedOperator(nextName('replay'), { set: 'front' });
    const res = await login(api, who.username);
    const key = randomUUID();
    const body = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
    const [first, second] = await Promise.all([
      change(res.json.accessToken, body, key),
      change(res.json.accessToken, body, key),
    ]);
    // One request does the change. The other replays the 204, or is refused as stale (401) when it
    // reached the guard after the change: never a second change, never a strike.
    expect([first.status, second.status].filter((s) => s === 204).length).toBeGreaterThanOrEqual(1);
    expect([first.status, second.status].every((s) => s === 204 || s === 401)).toBe(true);
    const stored = await rows(
      `SELECT response_status, response_body, request_hash FROM idempotency_keys WHERE scope LIKE $1`,
      [`operator:${who.id}:%`],
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]!.response_status).toBe(204);
    expect(stored[0]!.response_body).toBeNull();
    expect(JSON.stringify(stored)).not.toContain(NEW_PASSWORD);
    expect(JSON.stringify(stored)).not.toContain(PASSWORD);
    expect(
      await rows(
        `SELECT 1 FROM audit_log WHERE action = 'operator.password_changed' AND entity_id = $1`,
        [who.id],
      ),
    ).toHaveLength(1);
  });

  it('refuses the same key with a different body (422) and lets a refused change use its key again', async () => {
    const who = await seedOperator(nextName('reuse'), { set: 'front' });
    const res = await login(api, who.username);
    const key = randomUUID();
    // A refusal (wrong current password) stores nothing: the key is free.
    const wrong = await change(
      res.json.accessToken,
      { currentPassword: 'wrong wrong wrong', newPassword: NEW_PASSWORD },
      key,
    );
    expect(wrong.status).toBe(403);
    const ok = await change(
      res.json.accessToken,
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      key,
    );
    expect(ok.status).toBe(204);
    const fresh = await login(api, who.username, NEW_PASSWORD);
    const different = await change(
      fresh.json.accessToken,
      { currentPassword: NEW_PASSWORD, newPassword: 'another new passphrase 2027' },
      key,
    );
    expect(different.status).toBe(422);
    expect(different.json.code).toBe('idempotency_key_reused');
  });

  it('registers its audit actions with the audit service and writes through it', async () => {
    const service = api.app.get(AuditService);
    const record = vi.spyOn(service, 'record');
    const who = await seedOperator(nextName('viaservice'), { set: 'front' });
    await login(api, who.username);
    await login(api, who.username, 'wrong password!');
    // Success is audited in the sign-in transaction, the failure in its own one after the strike.
    expect(record.mock.calls.map((c) => c[2].action).sort()).toEqual([
      'operator.login_failed',
      'operator.login_succeeded',
    ]);
    const [entry] = await rows(
      `SELECT actor_type, actor_id, app FROM audit_log WHERE action = 'operator.login_succeeded' AND entity_id = $1`,
      [who.id],
    );
    expect(entry).toMatchObject({ actor_type: 'operator', actor_id: who.id, app: 'manager_web' });
    const [failed] = await rows(
      `SELECT actor_type, actor_id, app FROM audit_log WHERE action = 'operator.login_failed' AND entity_id = $1`,
      [who.id],
    );
    expect(failed).toMatchObject({ actor_type: 'system', actor_id: null });
    record.mockRestore();
  });

  it('rolls the whole sign-in back when the success audit fails (no session without an entry)', async () => {
    const service = api.app.get(AuditService);
    const record = vi.spyOn(service, 'record').mockRejectedValueOnce(new Error('audit down'));
    const who = await seedOperator(nextName('auditfail'), { set: 'front' });
    const res = await login(api, who.username);
    expect(res.status).toBe(500);
    expect(
      await rows('SELECT 1 FROM operator_sessions WHERE operator_id = $1', [who.id]),
    ).toHaveLength(0);
    record.mockRestore();
  });

  it('lets at most 5 current-password verifications start for 30 parallel wrong requests, without starving other logins (M1)', async () => {
    const who = await seedOperator(nextName('burstchange'), { set: 'front' });
    const bystander = await seedOperator(nextName('bystander'), { set: 'front' });
    const res = await login(api, who.username);
    const verify = vi.spyOn(api.hasher, 'verify');
    const wrong = { currentPassword: 'wrong wrong wrong', newPassword: NEW_PASSWORD };
    const [replies, other] = await Promise.all([
      Promise.all(Array.from({ length: 30 }, () => change(res.json.accessToken, wrong))),
      login(api, bystander.username, PASSWORD, {}),
    ]);
    const statuses = replies.map((r) => r.status);
    expect(verify.mock.calls.length - 1).toBeLessThanOrEqual(5);
    expect(statuses.filter((c) => c === 403)).toHaveLength(5);
    expect(statuses.every((c) => c === 403 || c === 429 || c === 401)).toBe(true);
    // The refused requests cost no hashing, so another operator's login is not turned away.
    expect(other.status).toBe(200);
    verify.mockRestore();
    // The five strikes are stored: the limit holds for the next call too.
    const again = await login(api, who.username);
    expect((await change(again.json.accessToken, wrong)).status).toBe(429);
  });

  it('does not burn the allowance for a right current password, even when the new one is refused', async () => {
    const who = await seedOperator(nextName('rightpw'), { set: 'front' });
    const res = await login(api, who.username);
    for (let i = 0; i < 8; i++) {
      const weak = await change(res.json.accessToken, {
        currentPassword: PASSWORD,
        newPassword: 'short',
      });
      expect(weak.status).toBe(422);
    }
    const ok = await change(res.json.accessToken, {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(ok.status).toBe(204);
  });

  it('keeps the audit cap exact when failures come from many addresses at once', async () => {
    const who = await seedOperator(nextName('capped'), { set: 'front' });
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        via(api, who.username, 'wrong password!', `203.0.113.${i + 1}`).catch(() => undefined),
      ),
    );
    expect(
      await auditCount(`action = 'operator.login_failed' AND entity_id = $1`, [who.id]),
    ).toBeLessThanOrEqual(5);
  });
});

// ---------------------------------------------------------------------------- P1-37

describe('P1-37 login and password change follow-ups', () => {
  const change = (token: string, currentPassword: string, newPassword: string, key?: string) =>
    post(
      api,
      '/auth/change-password',
      { currentPassword, newPassword },
      {
        authorization: `Bearer ${token}`,
        ...(key === undefined ? {} : { 'idempotency-key': key }),
      },
    );
  const endedEvents = (sessionId: string) =>
    rows(
      `SELECT actor_type, app, reason FROM audit_log
       WHERE entity_id = $1 AND action = 'operator_session.revoked'`,
      [sessionId],
    );

  it('audits, once, the session ended by too many wrong current passwords', async () => {
    const who = await seedOperator(nextName('toomany'));
    const res = await login(api, who.username);
    for (let i = 0; i < 6; i++) await change(res.json.accessToken, 'wrong wrong', NEW_PASSWORD);
    expect(await endedEvents(res.json.operator.sessionId)).toEqual([
      { actor_type: 'system', app: 'server', reason: 'password_change_failures' },
    ]);
  });

  it('ends and audits the session on a change with an expired temporary password', async () => {
    const who = await seedOperator(nextName('expiredchange'), {
      mustChange: true,
      mustChangeBy: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const res = await login(api, who.username);
    await rows(`UPDATE operators SET must_change_by = now() - interval '1 minute' WHERE id = $1`, [
      who.id,
    ]);
    const late = await change(res.json.accessToken, PASSWORD, NEW_PASSWORD);
    expect([late.status, late.json.code]).toEqual([403, 'temporary_password_expired']);
    const [session] = await rows('SELECT revoked_reason FROM operator_sessions WHERE id = $1', [
      res.json.operator.sessionId,
    ]);
    expect(session!.revoked_reason).toBe('temporary_password_expired');
    expect(await endedEvents(res.json.operator.sessionId)).toEqual([
      { actor_type: 'system', app: 'server', reason: 'temporary_password_expired' },
    ]);
    expect((await change(res.json.accessToken, PASSWORD, NEW_PASSWORD)).status).toBe(401);
  });

  const attemptRows = async () =>
    (await rows(`SELECT count(*)::int AS n FROM login_attempts WHERE kind = 'password_change'`))[0]!
      .n as number;

  it('writes no attempt rows for a repeat of a change that succeeded', async () => {
    const who = await seedOperator(nextName('replay'));
    const first = await login(api, who.username);
    const key = randomUUID();
    expect((await change(first.json.accessToken, PASSWORD, NEW_PASSWORD, key)).status).toBe(204);
    const again = await login(api, who.username, NEW_PASSWORD);
    const before = await attemptRows();
    for (let i = 0; i < 25; i++) {
      expect((await change(again.json.accessToken, PASSWORD, NEW_PASSWORD, key)).status).toBe(204);
    }
    expect(await attemptRows()).toBe(before);
  });

  it('bounds the rows of a refused new password repeated with one key', async () => {
    const who = await seedOperator(nextName('refused'));
    const res = await login(api, who.username);
    const key = randomUUID();
    const before = await attemptRows();
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) {
      statuses.push((await change(res.json.accessToken, PASSWORD, 'short', key)).status);
    }
    expect(statuses).toEqual([...Array<number>(20).fill(422), ...Array<number>(5).fill(429)]);
    // One strike and one refund for each attempt that was let through.
    expect((await attemptRows()) - before).toBe(40);
  });

  it('at the attempt cap answers 429 to a matching repeat and to any other request', async () => {
    const who = await seedOperator(nextName('capped'));
    const first = await login(api, who.username);
    const key = randomUUID();
    expect((await change(first.json.accessToken, PASSWORD, NEW_PASSWORD, key)).status).toBe(204);
    const { accessToken } = (await login(api, who.username, NEW_PASSWORD)).json;
    // The change was one attempt; 19 refused new passwords reach the cap of 20.
    for (let i = 0; i < 19; i++) {
      expect((await change(accessToken, NEW_PASSWORD, 'short')).status).toBe(422);
    }
    const before = await attemptRows();
    for (const [current, next] of [
      [PASSWORD, NEW_PASSWORD],
      ['a wrong guess here', NEW_PASSWORD],
    ] as const) {
      const reply = await change(accessToken, current, next, key);
      expect([reply.status, reply.json.code]).toEqual([429, 'rate_limited']);
    }
    expect(await attemptRows()).toBe(before);
  });

  it.each([
    ['a double space', 'Front  desk', 'Front desk'],
    ['hidden characters', ' Ma\u200bria\u00ad\u2019s\u2028 phone\ufe0f ', 'Maria\u2019s phone'],
    ['a lone surrogate', 'PC \ud800one', 'PC one'],
    ['100 emoji', '\u{1F600}'.repeat(100), '\u{1F600}'.repeat(100)],
    ['nothing but hidden characters', '\u200b\u200b', null],
  ])('signs in with a device name holding %s, cleaned', async (_what, sent, stored) => {
    const who = await seedOperator(nextName('device'));
    const res = await login(api, who.username, PASSWORD, { deviceLabel: sent });
    expect(res.status).toBe(200);
    const [session] = await rows('SELECT device_label FROM operator_sessions WHERE id = $1', [
      res.json.operator.sessionId,
    ]);
    expect(session!.device_label).toBe(stored);
    const [entry] = await rows(
      `SELECT changes FROM audit_log WHERE entity_id = $1 AND action = 'operator.login_succeeded'`,
      [who.id],
    );
    expect((entry!.changes as { deviceLabel?: { new: string } }).deviceLabel?.new ?? null).toBe(
      stored,
    );
  });
});
