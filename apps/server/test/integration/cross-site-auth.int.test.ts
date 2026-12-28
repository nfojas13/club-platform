import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
 * Cross-site sign-in and sign-out (ADR 0017, amendment of 2026-12-28; contract descriptions of
 * loginOperator and logoutOperator): JSON bodies only, a foreign Origin cannot sign in on the web,
 * and a 401 of logout clears the cookie only for the club's own web app.
 */

const ORIGIN = 'https://manager.example.com';
const EVIL = 'https://evil.example.com';
const FOREIGN = [EVIL, `${ORIGIN}.evil.com`, 'http://manager.example.com', 'null'];
const authEnv = {
  AUTH_JWT_SIGNING_KEY: 'Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa',
  AUTH_IDENTIFIER_HMAC_KEY: 'Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb',
  AUTH_ARGON2_MEMORY_KIB: '19456',
  AUTH_ARGON2_TIME_COST: '2',
};
const PASSWORD = 'correct horse battery staple';
const WRONG = 'wrong password!';
const USERNAME = 'cross.site';
const CLEARED =
  '__Secure-club_refresh=; HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth; Max-Age=0';
const web = { origin: ORIGIN, 'x-requested-with': 'club-web' };

interface Running {
  readonly app: INestApplication;
  readonly base: string;
  readonly hasher: PasswordHasher;
}

let sandbox: Sandbox;
/** `AUTH_ALLOWED_ORIGINS` holds ORIGIN. */
let api: Running;
/** `AUTH_ALLOWED_ORIGINS` is empty. */
let closed: Running;

const su = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.superUrl(), work);
const rows = (text: string, values: unknown[] = []) => su((c) => rowsOf(c, text, values));

async function start(allowedOrigins: string): Promise<Running> {
  const { logger } = captureLogger();
  const config = loadConfig({
    ...validEnv,
    DATABASE_URL: sandbox.appUrl(),
    NODE_ENV: 'test',
    IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
  });
  const app = await createApiApp(
    config,
    logger,
    [
      DatabaseModule.register(),
      AuditModule.register(),
      AuthModule.register({
        config: loadAuthConfig({ ...authEnv, AUTH_ALLOWED_ORIGINS: allowedOrigins }),
        sleep: () => Promise.resolve(),
      }),
    ],
    { principalSource: AccessTokenPrincipalSource },
  );
  await app.listen(0, '127.0.0.1');
  return {
    app,
    base: `http://127.0.0.1:${addressOf(app).port}/api/v1`,
    hasher: app.get(PasswordHasher),
  };
}

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  await su((c) =>
    c.query(`INSERT INTO organization (id, name) VALUES ($1, 'Pixel Arena')`, [randomUUID()]),
  );
  api = await start(ORIGIN);
  closed = await start('');
  const hash = await api.hasher.hash(PASSWORD);
  await su(async (c) => {
    const id = randomUUID();
    await c.query(
      `INSERT INTO operators (id, username, display_name, password_hash) VALUES ($1, $2, $2, $3)`,
      [id, USERNAME, hash],
    );
    await c.query(
      `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
       SELECT uuidv7(), $1, id, NULL FROM permission_sets WHERE system_key = 'owner'`,
      [id],
    );
  });
});
afterAll(async () => {
  await api?.app.close();
  await closed?.app.close();
  await sandbox?.destroy();
});

async function post(
  target: Running,
  path: string,
  headers: Record<string, string> = {},
  body?: string | Buffer,
) {
  const res = await fetch(`${target.base}${path}`, {
    method: 'POST',
    headers,
    ...(body === undefined ? {} : { body }),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    setCookies: res.headers.getSetCookie(),
    json: (text === '' ? {} : JSON.parse(text)) as {
      code?: string;
      accessToken?: string;
      refreshToken?: string;
      operator?: { sessionId: string };
    },
  };
}

const JSON_TYPE = { 'content-type': 'application/json' };
const credentials = (password = PASSWORD) => JSON.stringify({ username: USERNAME, password });
const jsonLogin = (target: Running, path: string, headers: Record<string, string> = {}) =>
  post(target, path, { ...JSON_TYPE, ...headers }, credentials());

/** Everything a sign-in could leave behind. */
async function traces() {
  const [row] = await rows(
    `SELECT (SELECT count(*) FROM login_attempts)::int AS attempts,
            (SELECT count(*) FROM operator_sessions)::int AS sessions,
            (SELECT count(*) FROM audit_log)::int AS audit`,
  );
  return row as { attempts: number; sessions: number; audit: number };
}

/** Runs the request and asserts that no password was checked and nothing was written. */
async function expectUntouched<T>(target: Running, request: () => Promise<T>): Promise<T> {
  const verify = vi.spyOn(target.hasher, 'verify');
  try {
    const before = await traces();
    const reply = await request();
    expect(verify).not.toHaveBeenCalled();
    expect(await traces()).toEqual(before);
    return reply;
  } finally {
    verify.mockRestore();
  }
}

describe('web sign-in: Origin check', () => {
  it('the password-check spy does see an ordinary sign-in (control for the tests below)', async () => {
    const verify = vi.spyOn(api.hasher, 'verify');
    expect((await jsonLogin(api, '/auth/login')).status).toBe(200);
    expect(verify).toHaveBeenCalled();
    verify.mockRestore();
  });

  it.each(FOREIGN)(
    'Origin %s: 403 csrf_check_failed with right and wrong password, no cookie, session or attempt',
    async (origin) => {
      for (const password of [PASSWORD, WRONG]) {
        const reply = await expectUntouched(api, () =>
          post(api, '/auth/login', { ...JSON_TYPE, origin }, credentials(password)),
        );
        expect(reply.status).toBe(403);
        expect(reply.json.code).toBe('csrf_check_failed');
        expect(reply.setCookies).toEqual([]);
      }
    },
  );

  it('X-Requested-With does not make a foreign Origin acceptable', async () => {
    const reply = await expectUntouched(api, () =>
      jsonLogin(api, '/auth/login', { origin: EVIL, 'x-requested-with': 'club-web' }),
    );
    expect(reply.status).toBe(403);
  });

  it('the Origin is checked before the body is validated', async () => {
    const reply = await post(api, '/auth/login', { ...JSON_TYPE, origin: EVIL }, '{}');
    expect(reply.status).toBe(403);
    expect(reply.json.code).toBe('csrf_check_failed');
  });

  it('a form posted from another site: the same 403', async () => {
    const reply = await expectUntouched(api, () =>
      post(
        api,
        '/auth/login',
        { origin: EVIL, 'content-type': 'application/x-www-form-urlencoded' },
        new URLSearchParams({ username: USERNAME, password: PASSWORD }).toString(),
      ),
    );
    expect(reply.status).toBe(403);
    expect(reply.json.code).toBe('csrf_check_failed');
    expect(reply.setCookies).toEqual([]);
  });

  it('an allowed Origin, without X-Requested-With, signs in', async () => {
    const reply = await jsonLogin(api, '/auth/login', { origin: ORIGIN });
    expect(reply.status).toBe(200);
    expect(reply.setCookies).toHaveLength(1);
  });

  it('no Origin (scripts and tools) signs in', async () => {
    const reply = await jsonLogin(api, '/auth/login');
    expect(reply.status).toBe(200);
    expect(reply.setCookies).toHaveLength(1);
  });

  it('empty allow-list: any Origin is 403, none signs in', async () => {
    for (const origin of [ORIGIN, EVIL, 'null']) {
      const reply = await expectUntouched(closed, () =>
        jsonLogin(closed, '/auth/login', { origin }),
      );
      expect(reply.status, origin).toBe(403);
      expect(reply.json.code).toBe('csrf_check_failed');
      expect(reply.setCookies).toEqual([]);
    }
    expect((await jsonLogin(closed, '/auth/login')).status).toBe(200);
  });
});

describe.each(['/auth/login', '/auth/mobile/login'])('%s reads JSON bodies only', (path) => {
  const form = new URLSearchParams({ username: USERNAME, password: PASSWORD }).toString();
  const multipart = ['username', USERNAME, 'password', PASSWORD];
  const multipartBody =
    `--b\r\nContent-Disposition: form-data; name="${multipart[0]}"\r\n\r\n${multipart[1]}\r\n` +
    `--b\r\nContent-Disposition: form-data; name="${multipart[2]}"\r\n\r\n${multipart[3]}\r\n--b--\r\n`;

  it.each([
    ['a form-encoded body', 'application/x-www-form-urlencoded', form],
    ['a text/plain body', 'text/plain', `username=${USERNAME}\r\npassword=${PASSWORD}`],
    ['JSON sent as text/plain', 'text/plain;charset=UTF-8', credentials()],
    ['JSON sent as a form', 'application/x-www-form-urlencoded', credentials()],
    ['a multipart body', 'multipart/form-data; boundary=b', multipartBody],
  ])('%s: 400 validation_failed, no password check, nothing written', async (_name, type, body) => {
    const reply = await expectUntouched(api, () => post(api, path, { 'content-type': type }, body));
    expect(reply.status).toBe(400);
    expect(reply.json.code).toBe('validation_failed');
    expect(reply.setCookies).toEqual([]);
    expect(reply.json.refreshToken).toBeUndefined();
  });

  it('broken JSON: 400 bad_request with a request ID', async () => {
    const reply = await expectUntouched(api, () => post(api, path, JSON_TYPE, '{"username":'));
    expect(reply.status).toBe(400);
    expect(reply.json.code).toBe('bad_request');
    expect(reply.headers.get('x-request-id')).toBeTruthy();
  });

  it('an oversized body: 413 payload_too_large with a request ID', async () => {
    const reply = await expectUntouched(api, () =>
      post(api, path, JSON_TYPE, credentials('x'.repeat(300_000))),
    );
    expect(reply.status).toBe(413);
    expect(reply.json.code).toBe('payload_too_large');
    expect(reply.headers.get('x-request-id')).toBeTruthy();
  });

  it('a body that is not valid UTF-8: 400 bad_request', async () => {
    const latin1 = Buffer.from(credentials('contrase\u00f1a'), 'latin1');
    const reply = await expectUntouched(api, () => post(api, path, JSON_TYPE, latin1));
    expect(reply.status).toBe(400);
    expect(reply.json.code).toBe('bad_request');
  });
});

describe('mobile sign-in', () => {
  it('needs no Origin and sets no cookie', async () => {
    const reply = await jsonLogin(api, '/auth/mobile/login');
    expect(reply.status).toBe(200);
    expect(reply.json.refreshToken).toBeTruthy();
    expect(reply.setCookies).toEqual([]);
  });
});

describe('logout: a 401 clears the cookie only for the web app itself', () => {
  async function signIn() {
    const reply = await jsonLogin(api, '/auth/login');
    expect(reply.status).toBe(200);
    return {
      access: reply.json.accessToken as string,
      cookie: (reply.setCookies[0] as string).split(';')[0] as string,
      sessionId: reply.json.operator?.sessionId as string,
    };
  }
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const revoked = async (sessionId: string) =>
    (await rows('SELECT revoked_at FROM operator_sessions WHERE id = $1', [sessionId]))[0]
      ?.revoked_at !== null;

  const refused: [string, Record<string, string>][] = [
    ['neither Origin nor header', {}],
    ['the header but no Origin', { 'x-requested-with': 'club-web' }],
    ['an allowed Origin but no header', { origin: ORIGIN }],
    ['a wrong header value', { origin: ORIGIN, 'x-requested-with': 'XMLHttpRequest' }],
    ...FOREIGN.map((origin): [string, Record<string, string>] => [
      `Origin ${origin} with the header`,
      { origin, 'x-requested-with': 'club-web' },
    ]),
  ];

  /** The three ways to get a 401 from this operation. */
  const situations: [string, () => Promise<Record<string, string>>][] = [
    ['no usable bearer token (guard)', () => Promise.resolve(bearer('garbage'))],
    [
      'an ended session (guard)',
      async () => {
        const s = await signIn();
        expect((await post(api, '/auth/logout', bearer(s.access))).status).toBe(204);
        return { ...bearer(s.access), cookie: s.cookie };
      },
    ],
    [
      'bearer token and cookie of different sessions (handler)',
      async () => {
        const a = await signIn();
        const b = await signIn();
        return { ...bearer(a.access), cookie: b.cookie };
      },
    ],
  ];

  describe.each(situations)('%s', (_name, credentialsOf) => {
    let sent: Record<string, string>;
    beforeAll(async () => {
      sent = await credentialsOf();
    });

    it.each(refused)('%s: 401 without Set-Cookie', async (_label, headers) => {
      const reply = await post(api, '/auth/logout', { ...sent, ...headers });
      expect(reply.status).toBe(401);
      expect(reply.json.code).toBe('unauthenticated');
      expect(reply.setCookies).toEqual([]);
    });

    it('allowed Origin and header: 401 that clears the cookie', async () => {
      const reply = await post(api, '/auth/logout', { ...sent, ...web });
      expect(reply.status).toBe(401);
      expect(reply.setCookies).toEqual([CLEARED]);
    });
  });

  it('a form posted from another site: 401 without Set-Cookie, and the session lives on', async () => {
    const s = await signIn();
    for (const origin of [EVIL, 'null']) {
      const reply = await post(
        api,
        '/auth/logout',
        { origin, 'content-type': 'application/x-www-form-urlencoded', cookie: s.cookie },
        'a=1',
      );
      expect(reply.status).toBe(401);
      expect(reply.setCookies).toEqual([]);
    }
    expect(await revoked(s.sessionId)).toBe(false);
  });

  it('empty allow-list: no 401 clears the cookie', async () => {
    const reply = await post(closed, '/auth/logout', web);
    expect(reply.status).toBe(401);
    expect(reply.setCookies).toEqual([]);
  });

  it('a 204 clears the cookie, with or without Origin and header', async () => {
    for (const headers of [{}, web]) {
      const s = await signIn();
      const reply = await post(api, '/auth/logout', { ...bearer(s.access), ...headers });
      expect(reply.status).toBe(204);
      expect(reply.setCookies).toEqual([CLEARED]);
      expect(await revoked(s.sessionId)).toBe(true);
    }
  });
});
