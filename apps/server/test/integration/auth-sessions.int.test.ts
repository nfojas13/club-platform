import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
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
import { addressOf, captureLogger, validEnv } from '../helpers.js';
import { Sandbox, rowsOf } from './sandbox.js';

/**
 * P1-14 (login, change-password, access tokens, permission guard) and P1-15 (sessions) wired
 * together as in production: a login creates the family through the sessions module, its cookie
 * or token refreshes, and the refreshed access token passes the permission guard.
 */

const ORIGIN = 'https://manager.example.com';
const authEnv = {
  AUTH_JWT_SIGNING_KEY: 'Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa',
  AUTH_IDENTIFIER_HMAC_KEY: 'Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb',
  AUTH_ARGON2_MEMORY_KIB: '19456',
  AUTH_ARGON2_TIME_COST: '2',
  AUTH_ALLOWED_ORIGINS: ORIGIN,
  AUTH_REFRESH_MIN_ROTATION_SECONDS: '0',
};
const PASSWORD = 'correct horse battery staple';
const NEW_PASSWORD = 'a brand new passphrase 2026';
const web = { origin: ORIGIN, 'x-requested-with': 'club-web' };

let sandbox: Sandbox;
let app: INestApplication;
let base: string;
let hasher: PasswordHasher;
const su = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.superUrl(), work);
const rows = (text: string, values: unknown[] = []) => su((c) => rowsOf(c, text, values));

/** The fields of the responses these tests read; the contract tests check the full shapes. */
interface Body {
  accessToken: string;
  refreshToken: string;
  code: string;
  operator: { sessionId: string };
  items: { id: string; current: boolean }[];
}

interface Reply {
  status: number;
  headers: Headers;
  json: Body;
}

async function call(
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<Reply> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: (text === '' ? {} : JSON.parse(text)) as Body,
  };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const cookieOf = (reply: Reply): string =>
  /club_refresh=([^;]+)/.exec(reply.headers.get('set-cookie') ?? '')?.[1] ?? '';
const cookieHeader = (token: string) => ({ cookie: `__Secure-club_refresh=${token}` });

async function seed(username: string, options: { mustChangeBy?: string } = {}): Promise<string> {
  const id = randomUUID();
  const hash = await hasher.hash(PASSWORD);
  await su(async (c) => {
    await c.query(
      `INSERT INTO operators (id, username, display_name, password_hash, must_change_password, must_change_by)
       VALUES ($1, $2, $2, $3, $4, $5)`,
      [id, username, hash, options.mustChangeBy !== undefined, options.mustChangeBy ?? null],
    );
    await c.query(
      `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
       SELECT uuidv7(), $1, id, NULL FROM permission_sets WHERE system_key = 'owner'`,
      [id],
    );
  });
  return id;
}

const login = (username: string, path = '/auth/login') =>
  call('POST', path, { body: { username, password: PASSWORD } });
const refreshWeb = (token: string) =>
  call('POST', '/auth/refresh', { headers: { ...web, ...cookieHeader(token) } });

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  await su(async (c) => {
    await c.query(`INSERT INTO organization (id, name) VALUES ($1, 'Pixel Arena')`, [randomUUID()]);
  });
  const { logger } = captureLogger();
  const config = loadConfig({
    ...validEnv,
    DATABASE_URL: sandbox.appUrl(),
    NODE_ENV: 'test',
    IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
  });
  app = await createApiApp(
    config,
    logger,
    [
      DatabaseModule.register(),
      AuditModule.register(),
      AuthModule.register({ config: loadAuthConfig(authEnv) }),
    ],
    { principalSource: AccessTokenPrincipalSource },
  );
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${addressOf(app).port}/api/v1`;
  hasher = app.get(PasswordHasher);
});
afterAll(async () => {
  await app.close();
  await sandbox.destroy();
});

describe('web: login cookie, then refresh, then the permission guard', () => {
  it('the cookie of a login refreshes, the new cookie replaces it, and the new access token works', async () => {
    const operatorId = await seed('web.refresh');
    const signedIn = await login('web.refresh');
    expect(signedIn.status).toBe(200);
    const first = cookieOf(signedIn);
    const sessionId = signedIn.json.operator.sessionId;

    const refreshed = await refreshWeb(first);
    expect(refreshed.status).toBe(200);
    const second = cookieOf(refreshed);
    expect(second).not.toBe(first);
    expect(refreshed.headers.get('set-cookie')).toMatch(/HttpOnly; Secure; SameSite=Strict/);
    expect(refreshed.json).not.toHaveProperty('refreshToken');

    const sessions = await call('GET', '/auth/sessions', {
      headers: bearer(refreshed.json.accessToken),
    });
    expect(sessions.status).toBe(200);
    expect(sessions.json.items.find((s: { current: boolean }) => s.current)?.id).toBe(sessionId);

    // The family keeps its id; the session list never shows a token or a hash.
    const [row] = await rows('SELECT id, operator_id FROM operator_sessions WHERE id = $1', [
      sessionId,
    ]);
    expect(row).toMatchObject({ id: sessionId, operator_id: operatorId });
    expect(JSON.stringify(sessions.json)).not.toMatch(/hash|token/i);

    // Both events went through the audit service of P1-11, with the allow-listed shape.
    const audit = await rows(
      `SELECT action, entity_type, actor_type FROM audit_log WHERE entity_id = $1 ORDER BY occurred_at`,
      [sessionId],
    );
    expect(audit).toEqual([
      {
        action: 'operator_session.refreshed',
        entity_type: 'operator_session',
        actor_type: 'operator',
      },
    ]);
  });

  it('a refresh without the origin check is refused before the cookie is read', async () => {
    await seed('web.csrf');
    const signedIn = await login('web.csrf');
    const token = cookieOf(signedIn);
    const out = await call('POST', '/auth/refresh', { headers: cookieHeader(token) });
    expect(out.status).toBe(403);
    expect((await refreshWeb(token)).status).toBe(200);
  });

  it('reuse of a replaced cookie outside the grace window revokes the family and is audited as a system event', async () => {
    await seed('web.reuse');
    const signedIn = await login('web.reuse');
    const sessionId = signedIn.json.operator.sessionId;
    const old = cookieOf(signedIn);
    const current = cookieOf(await refreshWeb(old));
    await su((c) =>
      c.query(
        `UPDATE operator_session_retired_tokens SET retired_at = now() - interval '1 minute' WHERE session_id = $1`,
        [sessionId],
      ),
    );
    expect((await refreshWeb(old)).status).toBe(401);
    expect((await refreshWeb(current)).status).toBe(401);
    const [session] = await rows('SELECT revoked_reason FROM operator_sessions WHERE id = $1', [
      sessionId,
    ]);
    expect(session?.revoked_reason).toBe('refresh_reuse_detected');
    const [event] = await rows(
      `SELECT actor_type, changes FROM audit_log WHERE entity_id = $1 AND action = 'operator_session.refresh_reuse_detected'`,
      [sessionId],
    );
    expect(event?.actor_type).toBe('system');
  });

  it('logout with the access token ends the session and clears the cookie; a second logout is 401 and clears it too', async () => {
    await seed('web.logout');
    const signedIn = await login('web.logout');
    const access = signedIn.json.accessToken;
    const out = await call('POST', '/auth/logout', { headers: bearer(access) });
    expect(out.status).toBe(204);
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');
    const again = await call('POST', '/auth/logout', { headers: { ...web, ...bearer(access) } });
    expect(again.status).toBe(401);
    expect(again.headers.get('set-cookie')).toContain('Max-Age=0');
    // Without the Origin and header of the web app, the same 401 leaves the cookie alone.
    const bare = await call('POST', '/auth/logout', { headers: bearer(access) });
    expect(bare.status).toBe(401);
    expect(bare.headers.get('set-cookie')).toBeNull();
    expect((await refreshWeb(cookieOf(signedIn))).status).toBe(401);
  });
});

describe('mobile: login body token, then refresh', () => {
  it('rotates the body token and the new access token passes the guard', async () => {
    await seed('mobile.refresh');
    const signedIn = await login('mobile.refresh', '/auth/mobile/login');
    expect(signedIn.status).toBe(200);
    const refreshed = await call('POST', '/auth/mobile/refresh', {
      body: { refreshToken: signedIn.json.refreshToken },
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.refreshToken).not.toBe(signedIn.json.refreshToken);
    const sessions = await call('GET', '/auth/sessions', {
      headers: bearer(refreshed.json.accessToken),
    });
    expect(sessions.status).toBe(200);
    // A web login's cookie does not refresh through the mobile route.
    await seed('mobile.cross');
    const web = await login('mobile.cross');
    expect(
      (await call('POST', '/auth/mobile/refresh', { body: { refreshToken: cookieOf(web) } }))
        .status,
    ).toBe(401);
  });
});

describe('a temporary password that was not changed in time', () => {
  async function expire(operatorId: string): Promise<void> {
    await su((c) =>
      c.query(`UPDATE operators SET must_change_by = now() - interval '1 minute' WHERE id = $1`, [
        operatorId,
      ]),
    );
  }

  it('is refused at web refresh and the session is revoked and audited', async () => {
    const operatorId = await seed('temp.web', {
      mustChangeBy: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const signedIn = await login('temp.web');
    expect(signedIn.status).toBe(200);
    const sessionId = signedIn.json.operator.sessionId;
    // Still inside the deadline: a refresh works (the operator may only change the password).
    const early = await refreshWeb(cookieOf(signedIn));
    expect(early.status).toBe(200);
    await expire(operatorId);
    const late = await refreshWeb(cookieOf(early));
    expect(late.status).toBe(401);
    expect(late.json.code).toBe('refresh_token_invalid');
    const [session] = await rows(
      'SELECT revoked_at, revoked_reason FROM operator_sessions WHERE id = $1',
      [sessionId],
    );
    expect(session?.revoked_reason).toBe('temporary_password_expired');
    const [event] = await rows(
      `SELECT reason FROM audit_log WHERE entity_id = $1 AND action = 'operator_session.revoked'`,
      [sessionId],
    );
    expect(event?.reason).toBe('temporary_password_expired');
    // The access token of that session is refused as well.
    const sessions = await call('GET', '/auth/sessions', {
      headers: bearer(early.json.accessToken),
    });
    expect(sessions.status).toBe(401);
  });

  it('is refused at mobile refresh too, and a retried (graced) token cannot get around it', async () => {
    const operatorId = await seed('temp.mobile', {
      mustChangeBy: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const signedIn = await login('temp.mobile', '/auth/mobile/login');
    const first = signedIn.json.refreshToken;
    const rotated = await call('POST', '/auth/mobile/refresh', { body: { refreshToken: first } });
    expect(rotated.status).toBe(200);
    await expire(operatorId);
    // The first token is retired and inside the grace window: still no way past the expiry.
    expect(
      (await call('POST', '/auth/mobile/refresh', { body: { refreshToken: first } })).status,
    ).toBe(401);
    expect(
      (
        await call('POST', '/auth/mobile/refresh', {
          body: { refreshToken: rotated.json.refreshToken },
        })
      ).status,
    ).toBe(401);
    const [session] = await rows(
      'SELECT revoked_reason FROM operator_sessions WHERE operator_id = $1',
      [operatorId],
    );
    expect(session?.revoked_reason).toBe('temporary_password_expired');
  });
});

describe('change-password and the session family', () => {
  it('keeps the calling session, ends the other, and the cookie still refreshes with the new auth_version', async () => {
    await seed('pw.change');
    const mine = await login('pw.change');
    const other = await login('pw.change');
    const changed = await call('POST', '/auth/change-password', {
      headers: { ...bearer(mine.json.accessToken), 'idempotency-key': randomUUID() },
      body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
    });
    expect(changed.status).toBe(204);
    // The old access token is stale now; the cookie of the kept session refreshes.
    expect(
      (await call('GET', '/auth/sessions', { headers: bearer(mine.json.accessToken) })).status,
    ).toBe(401);
    const refreshed = await refreshWeb(cookieOf(mine));
    expect(refreshed.status).toBe(200);
    expect(
      (
        await call('GET', '/auth/sessions', {
          headers: bearer(refreshed.json.accessToken),
        })
      ).status,
    ).toBe(200);
    expect((await refreshWeb(cookieOf(other))).status).toBe(401);
  });
});
