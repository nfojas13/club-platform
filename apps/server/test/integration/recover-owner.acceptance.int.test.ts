import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { PERMISSION_KEYS } from '@club/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { loadAuthConfig } from '../../src/modules/auth/index.js';
import { identifierHash } from '../../src/modules/auth/identifiers.js';
import { recoverOwnerCommand } from '../../src/setup/commands.js';
import { openSetupContext } from '../../src/setup/context.js';
import { createFirstOwner } from '../../src/setup/first-owner.js';
import { SocketClient } from '../socket-client.js';
import { ApiHarness, PASSWORD } from './api-harness.js';
import { rowsOf, Sandbox } from './sandbox.js';

/**
 * P1-35 acceptance tests of the owner recovery command, written from the approved spec: run at the
 * server only, interactive, only for an existing Owner (creates nobody, grants nothing), organization
 * name typed and confirmed, new temporary password (forced change, normal expiry), enables, lifts the
 * sign-in lock, ends all sessions, audits, never logs or stores the password, else changes nothing.
 */

const CLUB = 'Niño Gaming Café';
const OWNER = 'main.owner';
/** A marker that nothing else in the database or the output can contain by chance. */
const TEMP = `Qz7-${randomBytes(9).toString('hex')}-temporary`;

const key = () => randomBytes(48).toString('base64');
const authEnv = { AUTH_JWT_SIGNING_KEY: key(), AUTH_IDENTIFIER_HMAC_KEY: key() };
const envFor = (databaseUrl: string): Record<string, string> => ({
  ...authEnv,
  NODE_ENV: 'test',
  TRUST_PROXY: 'false',
  DATABASE_URL: databaseUrl,
  REDIS_URL: 'redis://127.0.0.1:6379',
  AUTH_ARGON2_MEMORY_KIB: '19456',
  AUTH_ARGON2_TIME_COST: '2',
});

let api: ApiHarness;
let env: Record<string, string>;
let ownerId: string;
let second: { id: string; username: string };
let ownerSetId: string;

async function makeOwner(): Promise<{ id: string; username: string }> {
  const operator = await api.createOperator();
  await api.query(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id)
     VALUES (uuidv7(), $1, $2)`,
    [operator.id, ownerSetId],
  );
  return operator;
}

beforeAll(async () => {
  api = await ApiHarness.start({ authEnv });
  env = envFor(api.sandbox.appUrl());
  const context = await openSetupContext(env);
  ({ operatorId: ownerId } = await createFirstOwner(context, {
    organizationName: CLUB,
    currency: 'PHP',
    timeZone: 'Asia/Manila',
    defaultLocale: 'en',
    username: OWNER,
    displayName: 'Main Owner',
    password: PASSWORD,
  }));
  await context.database.close();
  ownerSetId = (await api.query("SELECT id FROM permission_sets WHERE system_key = 'owner'"))[0]
    ?.id as string;
  second = await makeOwner();
});

afterAll(async () => {
  await api?.close();
});

interface RunOptions {
  readonly env?: Record<string, string>;
  readonly args?: readonly string[];
  readonly inputTty?: boolean;
  readonly outputTty?: boolean;
  /** Runs before the answer to the prompt that matches is typed. */
  readonly before?: { readonly prompt: RegExp; readonly act: () => Promise<unknown> };
}

/** Types the next answer at each prompt; closes the input when the answers run out. */
async function run(answers: readonly string[], options: RunOptions = {}) {
  const queue = [...answers];
  const input = Object.assign(new PassThrough(), {
    isTTY: options.inputTty ?? true,
    setRawMode: () => undefined,
  });
  const output = Object.assign(new PassThrough(), { isTTY: options.outputTty ?? true });
  const errors = new PassThrough();
  let shown = '';
  let failed = '';
  output.on('data', (chunk: Buffer) => {
    const text = chunk.toString();
    shown += text;
    if (!text.endsWith(': ')) return;
    setImmediate(() => {
      void (async () => {
        if (options.before?.prompt.test(text)) await options.before.act();
        const next = queue.shift();
        if (next === undefined) input.end();
        else input.write(`${next}\r`);
      })();
    });
  });
  errors.on('data', (chunk: Buffer) => (failed += chunk.toString()));
  // The command's own log writes to the process streams, not to the ones handed in.
  let logged = '';
  const spies = [process.stdout, process.stderr].map((stream) =>
    vi.spyOn(stream, 'write').mockImplementation((chunk: unknown) => {
      logged += String(chunk);
      return true;
    }),
  );
  try {
    const code = await recoverOwnerCommand(options.args ?? [], options.env ?? env, {
      input,
      output,
      errors,
    });
    return { code, shown, failed, logged, unused: queue.length };
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
}

const good = (username = OWNER, password = TEMP) => [username, CLUB, password, password, 'yes'];

/** Everything the command may change, or must never change. */
async function state() {
  const tables = [
    'organization',
    'operators',
    'operator_assignments',
    'permission_sets',
    'permission_set_items',
    'operator_sessions',
    'login_attempts',
    'audit_log',
  ];
  const out: Record<string, string[]> = {};
  for (const table of tables) {
    out[table] = (await api.query(`SELECT t::text AS row FROM ${table} t ORDER BY 1`)).map(
      (r) => r.row as string,
    );
  }
  return out;
}

const operatorRow = async (id: string) =>
  (
    await api.query(
      `SELECT status, password_hash, must_change_password, auth_version,
              extract(epoch FROM must_change_by - now())::float8 / 3600 AS hours
       FROM operators WHERE id = $1`,
      [id],
    )
  )[0] as {
    status: string;
    password_hash: string;
    must_change_password: boolean;
    auth_version: number;
    hours: number | null;
  };

const login = (username: string, password: string, path = '/auth/login') =>
  api.request('POST', path, { body: { username, password } });

const liveSessions = (id: string) =>
  api.query('SELECT id FROM operator_sessions WHERE operator_id = $1 AND revoked_at IS NULL', [id]);

const lastAuditId = async () =>
  (await api.query('SELECT id FROM audit_log ORDER BY id DESC LIMIT 1'))[0]?.id as string;

const auditSince = (id: string) =>
  api.query(
    `SELECT action, actor_type, actor_id, reason, entity_type, entity_id, occurred_at,
            changes::text AS changes, t::text AS row
     FROM audit_log t WHERE id > $1 ORDER BY id`,
    [id],
  );

async function expectRefused(answers: readonly string[], options: RunOptions = {}) {
  const before = await state();
  const result = await run(answers, options);
  expect(result.code, result.shown).toBe(1);
  expect(result.failed).not.toBe('');
  for (const text of [result.shown, result.failed, result.logged]) expect(text).not.toContain(TEMP);
  if (options.before === undefined) expect(await state()).toEqual(before);
  return result;
}

describe('run at the server, interactively', () => {
  it('is not offered by the API: there is no recovery route', async () => {
    const token = (await login(second.username, PASSWORD)).json?.accessToken as string;
    for (const path of ['/auth/recover-owner', `/operators/${ownerId}/recover`]) {
      expect((await api.request('POST', path, { token, body: {} })).status).toBe(404);
    }
  });

  it.each([
    ['input is piped', { inputTty: false }],
    ['output is redirected', { outputTty: false }],
  ])('refuses when the %s, although every answer is right', async (_name, options) => {
    const result = await expectRefused(good(), options);
    expect(result.unused).toBe(5);
  });

  it('takes no answer from the command line', async () => {
    const result = await expectRefused(good(), { args: [OWNER, CLUB, TEMP, '--yes'] });
    expect(result.unused).toBe(5);
  });

  it('takes no password or confirmation from the environment', async () => {
    await expectRefused([OWNER, CLUB], {
      env: { ...env, OWNER_PASSWORD: TEMP, RECOVER_OWNER_PASSWORD: TEMP, RECOVER_CONFIRM: 'yes' },
    });
  });
});

describe('only for an existing Owner: creates nobody, grants nothing', () => {
  it.each(['', 'nobody.here', "' OR 1=1 --", '%', 'main_owner'])(
    'refuses the user name %j',
    async (username) => {
      await expectRefused([username, CLUB, TEMP, TEMP, 'yes']);
    },
  );

  it('refuses an operator who holds every permission, but not the Owner set', async () => {
    const almost = await api.createOperator({
      assignments: [{ permissions: [...PERMISSION_KEYS] }],
    });
    await expectRefused(good(almost.username));
  });

  it('refuses a disabled non-owner, and does not enable them', async () => {
    const other = await api.createOperator({
      assignments: [{ permissions: ['operators.manage'] }],
    });
    await api.query("UPDATE operators SET status = 'disabled' WHERE id = $1", [other.id]);
    await expectRefused(good(other.username));
  });

  it('refuses a former owner whose Owner set was taken away', async () => {
    const former = await makeOwner();
    await api.query('DELETE FROM operator_assignments WHERE operator_id = $1', [former.id]);
    await expectRefused(good(former.username));
  });

  it('refuses when the Owner set is taken away while the questions are answered', async () => {
    const going = await makeOwner();
    let during: Awaited<ReturnType<typeof state>> | undefined;
    await expectRefused(good(going.username), {
      before: {
        prompt: /yes/i,
        act: async () => {
          await api.query('DELETE FROM operator_assignments WHERE operator_id = $1', [going.id]);
          during = await state();
        },
      },
    });
    expect(await state()).toEqual(during);
  });

  it('refuses on a database without any owner, and creates none', async () => {
    const sandbox = await Sandbox.create();
    try {
      await sandbox.migrate(defaultMigrationsDir());
      const result = await run(good(), { env: envFor(sandbox.appUrl()) });
      expect(result.code).toBe(1);
      expect(result.unused).toBe(5);
      const [counts] = await sandbox.as(sandbox.superUrl(), (c) =>
        rowsOf(
          c,
          `SELECT (SELECT count(*) FROM operators)::int AS operators,
                  (SELECT count(*) FROM organization)::int AS organizations`,
        ),
      );
      expect(counts).toEqual({ operators: 0, organizations: 0 });
    } finally {
      await sandbox.destroy();
    }
  });
});

describe('the organization name is typed and the recovery confirmed', () => {
  it.each(['', 'Nino Gaming Cafe', 'Niño Gaming', `${CLUB}!`, CLUB.toUpperCase(), 'yes'])(
    'refuses the organization name %j',
    async (name) => {
      await expectRefused([OWNER, name, TEMP, TEMP, 'yes']);
    },
  );

  it.each(['', 'n', 'no', 'y', 'yess', 'ok', CLUB])(
    'refuses the confirmation %j',
    async (answer) => {
      await expectRefused([OWNER, CLUB, TEMP, TEMP, answer]);
    },
  );

  it('changes nothing when the input closes at any question', async () => {
    const answers = good();
    for (let typed = 0; typed < answers.length; typed++) {
      await expectRefused(answers.slice(0, typed));
    }
  });
});

describe('any failure changes nothing', () => {
  it.each(['operator.enabled', 'operator.password_reset', 'operator.login_unlocked'])(
    'the database fails on the audit entry %s',
    async (action) => {
      const owner = await makeOwner();
      expect((await login(owner.username, PASSWORD)).status).toBe(200);
      await api.query("UPDATE operators SET status = 'disabled' WHERE id = $1", [owner.id]);
      await api.query(
        `CREATE OR REPLACE FUNCTION qa_fail() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN IF NEW.action = '${action}' THEN RAISE EXCEPTION 'qa'; END IF; RETURN NEW; END $$`,
      );
      await api.query(
        'CREATE TRIGGER qa_fail BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION qa_fail()',
      );
      try {
        await expectRefused(good(owner.username));
      } finally {
        await api.query('DROP TRIGGER qa_fail ON audit_log');
        await api.query('DROP FUNCTION qa_fail()');
      }
    },
  );
});

describe('recovery of a locked, disabled owner', () => {
  it('sets a temporary password, enables, unlocks, ends every session and audits', async () => {
    const web = await login(OWNER, PASSWORD);
    const mobile = await login(OWNER, PASSWORD, '/auth/mobile/login');
    expect([web.status, mobile.status]).toEqual([200, 200]);
    const other = await login(second.username, PASSWORD);

    const socket = await SocketClient.open(Number(new URL(api.base).port));
    socket.send({ type: 'authenticate', accessToken: mobile.json?.accessToken });
    expect((await socket.next()).type).toBe('connection.authenticated');

    // Locked from this address, and far over the per-name limit from another one.
    for (let i = 0; i < 5; i++) expect((await login(OWNER, 'wrong password 1')).status).toBe(401);
    expect((await login(OWNER, PASSWORD)).status).toBe(429);
    const identifierKey = loadAuthConfig(env).identifierKey;
    await api.query(
      `INSERT INTO login_attempts (kind, identifier_hash, ip, succeeded, attempted_at)
       SELECT 'login', $1, '203.0.113.9', false, now() FROM generate_series(1, 60)`,
      [identifierHash(identifierKey, 'login', OWNER)],
    );
    await api.query("UPDATE operators SET status = 'disabled' WHERE id = $1", [ownerId]);

    const before = await operatorRow(ownerId);
    const others = await api.query(
      'SELECT o::text AS row FROM operators o WHERE id <> $1 ORDER BY 1',
      [ownerId],
    );
    const grants = (await state()).operator_assignments;
    const sets = (await state()).permission_set_items;
    const operatorCount = (await state()).operators?.length;
    const mark = await lastAuditId();

    const result = await run(good());
    expect(result.code, result.failed).toBe(0);

    const after = await operatorRow(ownerId);
    expect(after.status).toBe('active');
    expect(after.must_change_password).toBe(true);
    expect(after.hours).toBeGreaterThan(71.9);
    expect(after.hours).toBeLessThanOrEqual(72);
    expect(after.password_hash).not.toBe(before.password_hash);
    expect(after.password_hash).toMatch(/^\$argon2id\$/);
    expect(after.auth_version).toBeGreaterThan(before.auth_version);

    // Nobody created, nothing granted, nobody else touched.
    const now = await state();
    expect(now.operators?.length).toBe(operatorCount);
    expect(now.operator_assignments).toEqual(grants);
    expect(now.permission_set_items).toEqual(sets);
    expect(
      await api.query('SELECT o::text AS row FROM operators o WHERE id <> $1 ORDER BY 1', [
        ownerId,
      ]),
    ).toEqual(others);
    expect(
      (await api.request('GET', '/auth/me', { token: other.json?.accessToken as string })).status,
    ).toBe(200);

    // Every session of the owner is over: access tokens, refresh token and the open socket.
    expect(await liveSessions(ownerId)).toEqual([]);
    for (const signedIn of [web, mobile]) {
      const token = signedIn.json?.accessToken as string;
      expect((await api.request('GET', '/auth/me', { token })).status).toBe(401);
    }
    const refreshed = await api.request('POST', '/auth/mobile/refresh', {
      body: { refreshToken: mobile.json?.refreshToken },
    });
    expect(refreshed.status).toBe(401);
    await expect(socket.closed).resolves.toBe(4401);

    // Audit: what was done to this owner, by the system, with a reason and a time, without secrets.
    const entries = await auditSince(mark);
    const mine = entries.filter((e) => e.entity_id === ownerId);
    expect(mine.map((e) => e.action)).toEqual(
      expect.arrayContaining([
        'operator.enabled',
        'operator.password_reset',
        'operator.login_unlocked',
      ]),
    );
    for (const entry of mine) {
      expect(entry).toMatchObject({
        actor_type: 'system',
        actor_id: null,
        entity_type: 'operator',
      });
      expect(entry.reason).toMatch(/recovery/i);
      expect(entry.occurred_at).toBeTruthy();
      expect(entry.row).not.toContain(TEMP);
      expect(entry.row).not.toContain('argon2');
    }

    // The lock is lifted and the new password works, but must be changed first.
    expect((await login(OWNER, PASSWORD)).status).toBe(401);
    const temporary = await login(OWNER, TEMP);
    expect(temporary.status, temporary.text).toBe(200);
    expect(temporary.json?.operator).toMatchObject({ mustChangePassword: true });
    const token = temporary.json?.accessToken as string;
    expect((await api.request('GET', '/operators', { token })).status).toBe(403);
  });

  it('never stores or logs the password: output, logs and every table', async () => {
    const result = await run(good());
    expect(result.code, result.failed).toBe(0);
    for (const text of [result.shown, result.failed, result.logged, api.capture.text]) {
      expect(text).not.toContain(TEMP);
    }
    const tables = await api.query(
      `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
       WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`,
    );
    expect(tables.length).toBeGreaterThan(5);
    for (const { name } of tables) {
      const hits = await api.query(
        `SELECT 1 FROM ${name as string} t WHERE position($1 in t::text) > 0 LIMIT 1`,
        [TEMP],
      );
      expect(hits, name as string).toEqual([]);
    }
  });

  it('gives the same expiry as an owner resetting a password, and the expiry is enforced', async () => {
    const target = await makeOwner();
    const token = (await login(second.username, PASSWORD)).json?.accessToken as string;
    const [{ version }] = (await api.query('SELECT version FROM operators WHERE id = $1', [
      target.id,
    ])) as [{ version: number }];
    const reset = await api.request('POST', `/operators/${target.id}/reset-password`, {
      token,
      body: { version, temporaryPassword: 'reset by an owner 55' },
    });
    expect(reset.status, reset.text).toBe(200);
    const viaApi = (await operatorRow(target.id)).hours as number;
    expect((await run(good(target.username))).code).toBe(0);
    expect(Math.abs(((await operatorRow(target.id)).hours as number) - viaApi)).toBeLessThan(0.05);

    await api.expireTemporaryPassword(target.id);
    expect((await login(target.username, TEMP)).status).toBe(401);
    // Recovering again is the way out of an expired temporary password.
    expect((await run(good(target.username))).code).toBe(0);
    expect((await login(target.username, TEMP)).status).toBe(200);
  });

  it('rejects a password that the policy refuses, without setting it', async () => {
    const before = await state();
    const result = await run([OWNER, CLUB, 'password123', 'short', OWNER]);
    expect(result.code).toBe(1);
    expect(await state()).toEqual(before);
  });

  it('leaves no live session when the old password is used while recovering', async () => {
    const owner = await makeOwner();
    const signIns = { list: [] as Promise<unknown>[] };
    const result = await run(good(owner.username), {
      before: {
        prompt: /yes/i,
        act: () => {
          for (let i = 0; i < 4; i++) signIns.list.push(login(owner.username, PASSWORD));
          return Promise.resolve();
        },
      },
    });
    expect(result.code, result.failed).toBe(0);
    await Promise.all(signIns.list);
    expect(await liveSessions(owner.id)).toEqual([]);
    expect((await login(owner.username, PASSWORD)).status).toBe(401);
  });

  it('two recoveries at once leave one of the two passwords, forced to change', async () => {
    const owner = await makeOwner();
    const passwords = ['first parallel passphrase 1', 'second parallel passphrase 2'];
    const { recoverOwner } = await import('../../src/setup/recover-owner.js');
    const contexts = await Promise.all([openSetupContext(env), openSetupContext(env)]);
    try {
      await Promise.all(
        contexts.map((c, i) =>
          recoverOwner(c, loadAuthConfig(env).identifierKey, {
            username: owner.username,
            organizationName: CLUB,
            temporaryPassword: passwords[i] as string,
          }),
        ),
      );
    } finally {
      await Promise.all(contexts.map((c) => c.database.close()));
    }
    const statuses = [];
    for (const password of passwords) statuses.push((await login(owner.username, password)).status);
    expect(statuses.sort()).toEqual([200, 401]);
    expect((await operatorRow(owner.id)).must_change_password).toBe(true);
  });

  it('ends an idle-expired web session as idle, as a password reset does (ADR 0021)', async () => {
    const owner = await makeOwner();
    expect((await login(owner.username, PASSWORD)).status).toBe(200);
    const [session] = await liveSessions(owner.id);
    await api.sandbox.as(api.sandbox.superUrl(), async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      // ENABLE ALWAYS triggers still fire under replica: switch the guards off by name.
      await c.query('ALTER TABLE operator_sessions DISABLE TRIGGER USER');
      await c.query(
        `UPDATE operator_sessions SET last_activity_at = now() - interval '3 hours' WHERE id = $1`,
        [session?.id],
      );
      await c.query('ALTER TABLE operator_sessions ENABLE TRIGGER USER');
      await c.query(
        `DO $$ DECLARE t text; BEGIN
           FOR t IN SELECT tgname FROM pg_trigger
                    WHERE tgrelid = 'operator_sessions'::regclass AND NOT tgisinternal LOOP
             EXECUTE format('ALTER TABLE operator_sessions ENABLE ALWAYS TRIGGER %I', t);
           END LOOP;
         END $$`,
      );
      await c.query('COMMIT');
    });
    const mark = await lastAuditId();
    expect((await run(good(owner.username))).code).toBe(0);

    const [ended] = await api.query('SELECT revoked_reason FROM operator_sessions WHERE id = $1', [
      session?.id,
    ]);
    expect(ended).toEqual({ revoked_reason: 'idle_timeout' });
    const entries = await auditSince(mark);
    expect(entries.filter((e) => e.entity_id === session?.id)).toMatchObject([
      { action: 'operator_session.revoked', reason: 'idle_timeout' },
    ]);
    const resetEntry = entries.find((e) => e.action === 'operator.password_reset');
    expect(resetEntry?.changes).toMatch(/"sessionsRevokedCount"[^}]*"new": ?0\b/);
  });
});
