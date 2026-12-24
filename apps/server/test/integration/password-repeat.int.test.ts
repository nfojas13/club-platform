import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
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
import { ChangePasswordService } from '../../src/modules/auth/change-password.service.js';
import { addressOf, captureLogger, validEnv, type LogCapture } from '../helpers.js';
import { Sandbox } from './sandbox.js';

/**
 * P1-37, rule 11: repeating a password change that succeeded, with the same key and body, gets the
 * first answer again, and nothing else gets past the password check or its limit.
 */

const PASSWORD = 'correct horse battery staple';
const NEW = 'a brand new passphrase 2026';
const OTHER = 'another new passphrase 2027';

let sandbox: Sandbox;
let app: INestApplication;
let base: string;
let hash: string;
let capture: LogCapture;

const sql = <T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> =>
  sandbox.as(sandbox.superUrl(), async (c) => (await c.query(text, values)).rows as T[]);

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: (text === '' ? {} : JSON.parse(text)) as {
      code?: string;
      accessToken?: string;
      operator?: { sessionId: string };
    },
  };
}

async function login(username: string, password: string) {
  const reply = await post('/auth/login', { username, password });
  expect(reply.status).toBe(200);
  return { token: reply.json.accessToken!, sessionId: reply.json.operator!.sessionId };
}

async function seedOperator(): Promise<{ id: string; username: string }> {
  const id = randomUUID();
  const username = `u${randomBytes(6).toString('hex')}`;
  await sql(
    `INSERT INTO operators (id, username, display_name, password_hash) VALUES ($1, $2, 'Maria', $3)`,
    [id, username, hash],
  );
  return { id, username };
}

const change = (token: string, key: string, currentPassword: string, newPassword: string) =>
  post(
    '/auth/change-password',
    { currentPassword, newPassword },
    { authorization: `Bearer ${token}`, 'idempotency-key': key },
  );

/** An operator whose change PASSWORD -> NEW succeeded under `key`, signed in again. */
async function changed() {
  const who = await seedOperator();
  const first = await login(who.username, PASSWORD);
  const key = randomUUID();
  expect((await change(first.token, key, PASSWORD, NEW)).status).toBe(204);
  return { ...who, key, ...(await login(who.username, NEW)) };
}

/** Wrong-password strikes that still count, over all operators (the tests run one at a time). */
async function strikes(): Promise<number> {
  const [row] = await sql<{ n: number }>(
    `SELECT (count(*) FILTER (WHERE NOT succeeded) - count(*) FILTER (WHERE succeeded))::int AS n
     FROM login_attempts WHERE kind = 'password_change'`,
  );
  return row!.n;
}

async function stateOf(operatorId: string, sessionId: string) {
  const [row] = await sql(
    `SELECT o.password_hash, o.auth_version, s.revoked_at, s.password_change_failures AS failures,
       (SELECT count(*)::int FROM audit_log
         WHERE action = 'operator.password_changed' AND entity_id = o.id) AS changes
     FROM operators o JOIN operator_sessions s ON s.operator_id = o.id
     WHERE o.id = $1 AND s.id = $2`,
    [operatorId, sessionId],
  );
  return row!;
}

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  await sql(`INSERT INTO organization (id, name) VALUES ($1, 'Pixel Arena')`, [randomUUID()]);
  const captured = captureLogger();
  capture = captured.capture;
  const config = loadConfig({
    ...validEnv,
    DATABASE_URL: sandbox.appUrl(),
    NODE_ENV: 'test',
    LOG_LEVEL: 'debug',
    IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
  });
  const auth = AuthModule.register({
    config: loadAuthConfig({
      AUTH_JWT_SIGNING_KEY: 'Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa',
      AUTH_IDENTIFIER_HMAC_KEY: 'Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb',
      AUTH_ARGON2_MEMORY_KIB: '19456',
      AUTH_ARGON2_TIME_COST: '2',
    }),
    sleep: () => Promise.resolve(),
  });
  app = await createApiApp(
    config,
    captured.logger,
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

describe('rule-11 a repeated password change', () => {
  it('answers 204 every time, changes nothing and counts no failed attempt', async () => {
    const who = await changed();
    const before = await stateOf(who.id, who.sessionId);
    const counted = await strikes();

    // More often than the limit of wrong passwords.
    for (let i = 0; i < 8; i++) {
      expect((await change(who.token, who.key, PASSWORD, NEW)).status).toBe(204);
    }

    expect(await stateOf(who.id, who.sessionId)).toEqual(before);
    expect(before).toMatchObject({ failures: 0, revoked_at: null, changes: 1 });
    expect(await strikes()).toBe(counted);
    expect(capture.text).not.toContain(PASSWORD);
    expect(capture.text).not.toContain(NEW);
  });

  it('stores a keyed fingerprint only: no password and no plain hash of the request', async () => {
    const who = await changed();
    const stored = await sql(
      `SELECT request_hash, response_body FROM idempotency_keys WHERE scope LIKE $1`,
      [`operator:${who.id}:%`],
    );
    expect(stored).toHaveLength(1);
    const dump = JSON.stringify(stored);
    for (const value of [
      PASSWORD,
      NEW,
      JSON.stringify({ currentPassword: PASSWORD, newPassword: NEW }),
    ]) {
      expect(dump).not.toContain(value);
      expect(dump).not.toContain(createHash('sha256').update(value).digest('hex'));
    }
  });

  it('refuses another body under the key with 422 when the current password is right', async () => {
    const who = await changed();
    for (const next of [OTHER, 'short']) {
      const reply = await change(who.token, who.key, NEW, next);
      expect([reply.status, reply.json.code]).toEqual([422, 'idempotency_key_reused']);
    }
    expect(await stateOf(who.id, who.sessionId)).toMatchObject({ failures: 0, changes: 1 });
  });

  it('counts a wrong password under a used key, so it is no free way to guess, and ends the session', async () => {
    const who = await changed();
    // The old password with another new one, then guesses.
    for (const [current, next] of [
      [PASSWORD, OTHER],
      ['guess one', NEW],
      ['guess two', NEW],
      ['guess three', NEW],
      ['guess four', NEW],
    ] as const) {
      const reply = await change(who.token, who.key, current, next);
      expect([reply.status, reply.json.code]).toEqual([403, 'current_password_incorrect']);
    }
    expect((await stateOf(who.id, who.sessionId)).revoked_at).not.toBeNull();
    expect((await change(who.token, who.key, PASSWORD, NEW)).status).toBe(401);

    // With the allowance used up even the exact repeat waits: its 204 cannot test passwords.
    const again = await login(who.username, NEW);
    expect((await change(again.token, who.key, PASSWORD, NEW)).status).toBe(429);
    expect((await change(again.token, who.key, PASSWORD, OTHER)).status).toBe(429);
  });

  it('counts a repeat under another key as a wrong password, as before', async () => {
    const who = await changed();
    const counted = await strikes();
    const reply = await change(who.token, randomUUID(), PASSWORD, NEW);
    expect([reply.status, reply.json.code]).toEqual([403, 'current_password_incorrect']);
    expect(await strikes()).toBe(counted + 1);
    expect((await stateOf(who.id, who.sessionId)).failures).toBe(1);
  });

  it('never gives one operator the stored answer of another', async () => {
    const first = await changed();
    const other = await seedOperator();
    const session = await login(other.username, PASSWORD);
    // Same key and body: for this operator it is a new request, checked and carried out.
    const before = await stateOf(other.id, session.sessionId);
    expect((await change(session.token, first.key, PASSWORD, NEW)).status).toBe(204);
    const after = await stateOf(other.id, session.sessionId);
    expect(after.password_hash).not.toBe(before.password_hash);
    expect(after.changes).toBe(1);
  });

  it('is safe when identical first requests run at the same moment', async () => {
    const who = await seedOperator();
    const session = await login(who.username, PASSWORD);
    const [row] = await sql<{ auth_version: number }>(
      `SELECT auth_version FROM operators WHERE id = $1`,
      [who.id],
    );
    const counted = await strikes();
    const input = {
      operatorId: who.id,
      sessionId: session.sessionId,
      authVersion: row!.auth_version,
      temporaryPasswordExpired: false,
      idempotencyKey: randomUUID(),
      currentPassword: PASSWORD,
      newPassword: NEW,
      ip: '127.0.0.1',
    };
    const service = app.get(ChangePasswordService);

    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => service.changePassword(input)),
    );

    // Done, replayed, or (read after the change) a stale sign-in that a refresh and repeat solves.
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ status: 401 });
    }
    expect(await stateOf(who.id, session.sessionId)).toMatchObject({
      changes: 1,
      failures: 0,
      revoked_at: null,
    });
    expect(await strikes()).toBe(counted);
  });

  it('is safe when identical repeats run at the same moment', async () => {
    const who = await changed();
    const counted = await strikes();
    const replies = await Promise.all(
      Array.from({ length: 4 }, () => change(who.token, who.key, PASSWORD, NEW)),
    );
    expect(replies.map((r) => r.status)).toEqual([204, 204, 204, 204]);
    expect(await strikes()).toBe(counted);
  });
});
