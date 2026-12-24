import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CurrentOperator } from '@club/contracts';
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
import { addressOf, captureLogger, validEnv } from '../helpers.js';
import { Sandbox } from './sandbox.js';

/**
 * P1-25: what the web app depends on. A reload has only the refresh cookie: it refreshes, then asks
 * `GET /auth/me`. A lost password-change answer relies on the idempotency key.
 */

const ORIGIN = 'https://manager.test';
const PASSWORD = 'correct horse battery staple';

let sandbox: Sandbox;
let app: INestApplication;
let base: string;
let hash: string;

const sql = (text: string, values: unknown[] = []) =>
  sandbox.as(sandbox.superUrl(), async (c) => void (await c.query(text, values)));

async function call(
  method: string,
  path: string,
  options: {
    token?: string;
    cookie?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: (text === '' ? {} : JSON.parse(text)) as Partial<CurrentOperator> & {
      code?: string;
      accessToken?: string;
      operator?: CurrentOperator;
    },
  };
}

const cookieOf = (headers: Headers) => headers.getSetCookie()[0]!.split(';')[0]!;
const web = { origin: ORIGIN, 'x-requested-with': 'club-web' };
const refresh = (cookie: string) => call('POST', '/auth/refresh', { cookie, headers: web });

async function signedIn(mustChange = false) {
  const id = randomUUID();
  const username = `u${randomBytes(6).toString('hex')}`;
  await sql(
    `INSERT INTO operators (id, username, display_name, password_hash, must_change_password)
     VALUES ($1, $2, 'Maria Santos', $3, $4)`,
    [id, username, hash, mustChange],
  );
  await sql(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
     SELECT uuidv7(), $1, id, NULL FROM permission_sets WHERE system_key = 'owner'`,
    [id],
  );
  const reply = await call('POST', '/auth/login', { body: { username, password: PASSWORD } });
  expect(reply.status).toBe(200);
  return {
    token: reply.json.accessToken!,
    operator: reply.json.operator!,
    cookie: cookieOf(reply.headers),
  };
}

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  await sql(`INSERT INTO organization (id, name) VALUES ($1, 'Pixel Arena')`, [randomUUID()]);
  const { logger } = captureLogger();
  const config = loadConfig({
    ...validEnv,
    DATABASE_URL: sandbox.appUrl(),
    NODE_ENV: 'test',
    IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
  });
  const auth = AuthModule.register({
    config: loadAuthConfig({
      AUTH_JWT_SIGNING_KEY: 'Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa',
      AUTH_IDENTIFIER_HMAC_KEY: 'Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb',
      AUTH_ARGON2_MEMORY_KIB: '19456',
      AUTH_ARGON2_TIME_COST: '2',
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      AUTH_REFRESH_MIN_ROTATION_SECONDS: '0',
    }),
    sleep: () => Promise.resolve(),
  });
  app = await createApiApp(
    config,
    logger,
    [DatabaseModule.register(), AuditModule.register(), auth],
    { principalSource: AccessTokenPrincipalSource },
  );
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${addressOf(app).port}/api/v1`;
  hash = await app.get(PasswordHasher).hash(PASSWORD);
});
afterAll(async () => {
  await app.close();
  await sandbox.destroy();
});

describe('P1-25 a reload restores the operator and their permissions', () => {
  it('refresh from the cookie, then /auth/me, answers what login answered', async () => {
    const before = await signedIn();
    const renewed = await refresh(before.cookie);
    expect(renewed.status).toBe(200);
    const reply = await call('GET', '/auth/me', { token: renewed.json.accessToken! });
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual(before.operator);
    expect(reply.json.permissions!.length).toBeGreaterThan(0);
  });

  it('the cookie alone does not open /auth/me', async () => {
    const { cookie } = await signedIn();
    const reply = await call('GET', '/auth/me', { cookie, headers: web });
    expect(reply.status).toBe(401);
    expect(reply.json).not.toHaveProperty('permissions');
  });

  it('after sign-out neither the old token nor the old cookie gets back in', async () => {
    const { token, cookie } = await signedIn();
    expect((await call('POST', '/auth/logout', { token })).status).toBe(204);
    expect((await refresh(cookie)).status).toBe(401);
    expect((await call('GET', '/auth/me', { token })).status).toBe(401);
  });
});

describe('P1-25 a password change whose answer was lost', () => {
  const NEW = 'a brand new passphrase';
  const change = (token: string, key: string, currentPassword: string, newPassword: string) =>
    call('POST', '/auth/change-password', {
      token,
      headers: { 'idempotency-key': key },
      body: { currentPassword, newPassword },
    });

  it('the old token is dead, a refreshed one shows that the change happened', async () => {
    const { token, cookie } = await signedIn(true);
    expect((await change(token, randomUUID(), PASSWORD, NEW)).status).toBe(204);
    expect((await call('GET', '/auth/me', { token })).status).toBe(401);
    const renewed = await refresh(cookie);
    const reply = await call('GET', '/auth/me', { token: renewed.json.accessToken! });
    expect(reply.json.mustChangePassword).toBe(false);
  });

  async function changed() {
    const { token, cookie } = await signedIn();
    const key = randomUUID();
    expect((await change(token, key, PASSWORD, NEW)).status).toBe(204);
    return { key, next: (await refresh(cookie)).json.accessToken! };
  }

  // P1-12: "a repeat returns the first response". The web client repeats a lost POST with its key.
  it('the same key and body repeats the first answer', async () => {
    const { key, next } = await changed();
    const repeat = await change(next, key, PASSWORD, NEW);
    expect([repeat.status, repeat.json.code]).toEqual([204, undefined]);
  });

  it('the same key with another body is refused as reused', async () => {
    const { key, next } = await changed();
    const other = await change(next, key, NEW, 'yet another passphrase');
    expect([other.status, other.json.code]).toEqual([422, 'idempotency_key_reused']);
  });
});
