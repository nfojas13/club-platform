import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OWNER_ONLY_PERMISSION_KEYS, PERMISSION_KEYS, type CurrentOperator } from '@club/contracts';
import { createApiApp } from '../../src/bootstrap/run.js';
import { loadConfig } from '../../src/common/config/config.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { DatabaseModule } from '../../src/db/index.js';
import { AuditModule } from '../../src/modules/audit/index.js';
import {
  AccessTokenPrincipalSource,
  AccessTokenService,
  AuthModule,
  PasswordHasher,
  loadAuthConfig,
} from '../../src/modules/auth/index.js';
import { addressOf, captureLogger, validEnv } from '../helpers.js';
import { Sandbox } from './sandbox.js';

/**
 * P1-25 / P1-37: `GET /auth/me` against real PostgreSQL, with real access tokens. The answer comes
 * from the database for the verified principal, and matches what login answers.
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
const matches = (name: string, value: unknown): boolean => {
  const validate = ajv.getSchema(`api#/components/schemas/${name}`);
  if (!validate) throw new Error(`contract schema ${name} not found`);
  return validate(value) as boolean;
};

const PASSWORD = 'correct horse battery staple';

let sandbox: Sandbox;
let app: INestApplication;
let base: string;
let hash: string;
let tokens: AccessTokenService;

const sql = <T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> =>
  sandbox.as(sandbox.superUrl(), async (c) => (await c.query(text, values)).rows as T[]);

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: CurrentOperator & { code?: string };
}

async function call(
  method: string,
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: (text === '' ? {} : JSON.parse(text)) as Reply['json'],
  };
}

const me = (token?: string, path = '/auth/me') =>
  call('GET', path, token === undefined ? {} : { token });

function expectNotCached(reply: Reply): void {
  expect(reply.headers.get('cache-control')).toBe('no-store');
  expect(reply.headers.get('pragma')).toBe('no-cache');
}

async function seedBranch(code: string): Promise<string> {
  const id = randomUUID();
  await sql(`INSERT INTO branches (id, code, name) VALUES ($1, $2, $3)`, [id, code, `B ${code}`]);
  return id;
}

async function seedSet(keys: string[]): Promise<string> {
  const id = randomUUID();
  await sql(`INSERT INTO permission_sets (id, name) VALUES ($1, $2)`, [id, `set ${id}`]);
  for (const key of keys) {
    await sql(
      `INSERT INTO permission_set_items (permission_set_id, permission_key) VALUES ($1, $2)`,
      [id, key],
    );
  }
  return id;
}

const assign = (operatorId: string, setId: string, branchId: string | null) =>
  sql(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id) VALUES (uuidv7(), $1, $2, $3)`,
    [operatorId, setId, branchId],
  );

async function seedOperator(
  options: { mustChange?: boolean; mustChangeBy?: string } = {},
): Promise<{ id: string; username: string }> {
  const id = randomUUID();
  const username = `u${randomBytes(6).toString('hex')}`;
  await sql(
    `INSERT INTO operators (id, username, display_name, password_hash, must_change_password, must_change_by)
     VALUES ($1, $2, 'Maria Santos', $3, $4, $5)`,
    [id, username, hash, options.mustChange ?? false, options.mustChangeBy ?? null],
  );
  return { id, username };
}

async function signIn(username: string, path = '/auth/login') {
  const reply = await call('POST', path, { body: { username, password: PASSWORD } });
  expect(reply.status).toBe(200);
  const body = reply.json as unknown as { accessToken: string; operator: CurrentOperator };
  return { token: body.accessToken, operator: body.operator };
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
  tokens = app.get(AccessTokenService);
});
afterAll(async () => {
  await app.close();
  await sandbox.destroy();
});

describe('GET /auth/me', () => {
  it('answers what login answered, in the contract shape, never cached, with no secret', async () => {
    const branch = await seedBranch('AA');
    const who = await seedOperator();
    await assign(who.id, await seedSet(['sales.create', 'mobile.use']), branch);
    const { token, operator } = await signIn(who.username);

    const reply = await me(token);

    expect(reply.status).toBe(200);
    expectNotCached(reply);
    expect(matches('CurrentOperator', reply.json)).toBe(true);
    expect(reply.json).toEqual(operator);
    expect(reply.json).toMatchObject({
      id: who.id,
      mustChangePassword: false,
      organization: { name: 'Pixel Arena', currency: 'PHP', timeZone: 'Asia/Manila' },
      permissions: [
        { permission: 'mobile.use', allBranches: false, branchIds: [branch] },
        { permission: 'sales.create', allBranches: false, branchIds: [branch] },
      ],
    });
    expect(reply.text).not.toMatch(/argon2|password_?hash|refresh|authVersion/i);
  });

  it('serves a mobile session too', async () => {
    const who = await seedOperator();
    await assign(who.id, await seedSet(['mobile.use']), null);
    const { token, operator } = await signIn(who.username, '/auth/mobile/login');
    const reply = await me(token);
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual(operator);
  });

  it('gives an operator without assignments an empty list, and needs no permission', async () => {
    const who = await seedOperator();
    const { token } = await signIn(who.username);
    const reply = await me(token);
    expect(reply.status).toBe(200);
    expect(reply.json.permissions).toEqual([]);
    expect(reply.json.branches).toEqual([]);
  });

  it('gives the Owner every permission of the catalogue but the owner-only ones', async () => {
    const who = await seedOperator();
    await sql(
      `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
       SELECT uuidv7(), $1, id, NULL FROM permission_sets WHERE system_key = 'owner'`,
      [who.id],
    );
    const { token } = await signIn(who.username);
    const { permissions } = (await me(token)).json;
    expect(permissions.map((p) => p.permission).sort()).toEqual(
      PERMISSION_KEYS.filter(
        (key) => !(OWNER_ONLY_PERMISSION_KEYS as readonly string[]).includes(key),
      ).sort(),
    );
    expect(permissions.every((p) => p.allBranches)).toBe(true);
  });

  it('merges per-branch grants, and lists an archived branch that grants nothing', async () => {
    const first = await seedBranch('BA');
    const second = await seedBranch('BB');
    const closing = await seedBranch('BC');
    const unrelated = await seedBranch('BD');
    const who = await seedOperator();
    const sales = await seedSet(['sales.create']);
    const mobile = await seedSet(['mobile.use']);
    await assign(who.id, sales, first);
    await assign(who.id, sales, second);
    await assign(who.id, mobile, closing);
    const { token } = await signIn(who.username);
    const before = (await me(token)).json;
    expect(before.permissions.map((p) => p.permission)).toEqual(['mobile.use', 'sales.create']);

    await sql(`UPDATE branches SET status = 'archived', version = version + 1 WHERE id = $1`, [
      closing,
    ]);
    const after = (await me(token)).json;

    expect(after.permissions).toEqual([
      { permission: 'sales.create', allBranches: false, branchIds: [first, second].sort() },
    ]);
    expect(after.branches.map((b) => [b.id, b.status])).toEqual([
      [first, 'active'],
      [second, 'active'],
      [closing, 'archived'],
    ]);
    expect(after.branches.map((b) => b.id)).not.toContain(unrelated);
    expect(matches('CurrentOperator', after)).toBe(true);
  });

  it('reads current data with the same token: a changed name, set and organization show at once', async () => {
    const who = await seedOperator();
    const set = await seedSet(['sales.create', 'mobile.use']);
    await assign(who.id, set, null);
    const { token, operator } = await signIn(who.username);
    await sql(
      `DELETE FROM permission_set_items WHERE permission_set_id = $1 AND permission_key = 'sales.create'`,
      [set],
    );
    await sql(
      `UPDATE operators SET display_name = 'Renamed', version = version + 1 WHERE id = $1`,
      [who.id],
    );
    await sql(`UPDATE organization SET name = 'New Name', version = version + 1`);

    const reply = await me(token);

    await sql(`UPDATE organization SET name = 'Pixel Arena', version = version + 1`);
    expect(reply.status).toBe(200);
    expect(reply.json.displayName).toBe('Renamed');
    expect(reply.json.organization.name).toBe('New Name');
    expect(reply.json.permissions).toEqual([{ permission: 'mobile.use', allBranches: true }]);
    expect(reply.json.sessionId).toBe(operator.sessionId);
  });

  it('takes the operator and the session from the token alone, never from the request', async () => {
    const who = await seedOperator();
    const other = await seedOperator();
    const theirs = await signIn(other.username);
    const { token, operator } = await signIn(who.username);
    const reply = await call(
      'GET',
      `/auth/me?operatorId=${other.id}&sessionId=${theirs.operator.sessionId}`,
      { token, headers: { 'x-operator-id': other.id } },
    );
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual(operator);
  });

  it('allows an operator who must change the password, while other routes are refused', async () => {
    const who = await seedOperator({ mustChange: true });
    const { token, operator } = await signIn(who.username);
    const reply = await me(token);
    expect(reply.status).toBe(200);
    expect(reply.json.mustChangePassword).toBe(true);
    expect(reply.json).toEqual(operator);
    const blocked = await call('GET', '/auth/sessions', { token });
    expect(blocked.status).toBe(403);
    expect(blocked.json.code).toBe('password_change_required');
  });
});

describe('GET /auth/me denied', () => {
  function expectDenied(reply: Reply, status: number, code: string): void {
    expect(reply.status).toBe(status);
    expect(reply.json.code).toBe(code);
    expectNotCached(reply);
    expect(matches('Problem', reply.json)).toBe(true);
    expect(reply.json).not.toHaveProperty('permissions');
  }

  it('401 without a token, with a forged one, and with a validly signed one naming no session', async () => {
    const who = await seedOperator();
    const { token } = await signIn(who.username);
    const [head, payload] = token.split('.');
    const unknown = tokens.sign({ sub: who.id, sid: randomUUID(), av: 1 }, new Date()).token;
    for (const bad of [undefined, 'not-a-token', `${head}.${payload}.AAAA`, unknown]) {
      expectDenied(await me(bad), 401, 'unauthenticated');
    }
  });

  it('401 for an expired access token', async () => {
    const who = await seedOperator();
    const { operator } = await signIn(who.username);
    const old = tokens.sign(
      { sub: who.id, sid: operator.sessionId, av: 1 },
      new Date(Date.now() - 3_600_000),
    ).token;
    expectDenied(await me(old), 401, 'unauthenticated');
  });

  it("401 for another operator's session in a validly signed token", async () => {
    const who = await seedOperator();
    const other = await seedOperator();
    const theirs = await signIn(other.username);
    const mixed = tokens.sign(
      { sub: who.id, sid: theirs.operator.sessionId, av: 1 },
      new Date(),
    ).token;
    expectDenied(await me(mixed), 401, 'unauthenticated');
  });

  it('401 after the operator signed out', async () => {
    const who = await seedOperator();
    const { token } = await signIn(who.username);
    expect((await call('POST', '/auth/logout', { token })).status).toBe(204);
    expectDenied(await me(token), 401, 'unauthenticated');
  });

  it('401 after the session was revoked, and only that session', async () => {
    const who = await seedOperator();
    const lost = await signIn(who.username);
    const kept = await signIn(who.username);
    const removed = await call('DELETE', `/auth/sessions/${lost.operator.sessionId}`, {
      token: kept.token,
    });
    expect(removed.status).toBe(204);
    expectDenied(await me(lost.token), 401, 'unauthenticated');
    expect((await me(kept.token)).status).toBe(200);
  });

  it('401 for a disabled operator', async () => {
    const who = await seedOperator();
    const { token } = await signIn(who.username);
    await sql(`UPDATE operators SET status = 'disabled', version = version + 1 WHERE id = $1`, [
      who.id,
    ]);
    expectDenied(await me(token), 401, 'unauthenticated');
  });

  it('403 temporary_password_expired once the temporary password ran out', async () => {
    const who = await seedOperator({
      mustChange: true,
      mustChangeBy: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const { token } = await signIn(who.username);
    await sql(
      `UPDATE operators SET must_change_by = now() - interval '1 second', version = version + 1 WHERE id = $1`,
      [who.id],
    );
    expectDenied(await me(token), 403, 'temporary_password_expired');
  });
});
