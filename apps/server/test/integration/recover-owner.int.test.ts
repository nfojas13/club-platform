import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { loadAuthConfig } from '../../src/modules/auth/index.js';
import { recoverOwnerCommand } from '../../src/setup/commands.js';
import { openSetupContext, SetupRefusedError, type SetupContext } from '../../src/setup/context.js';
import { createFirstOwner } from '../../src/setup/first-owner.js';
import { recoverOwner, recoveryReason } from '../../src/setup/recover-owner.js';
import { ApiHarness, PASSWORD } from './api-harness.js';
import { rowsOf, Sandbox } from './sandbox.js';

/** P1-35: `pnpm db:recover-owner` against real PostgreSQL, and sign-in through the real API. */

const CLUB = 'Juan’s Café & Games';
const OWNER = 'first.owner';
const TEMPORARY = 'temporary lantern orbit 41';
const CHOSEN = 'a brand new passphrase 2026';

const key = () => randomBytes(48).toString('base64');
const authEnv = { AUTH_JWT_SIGNING_KEY: key(), AUTH_IDENTIFIER_HMAC_KEY: key() };

let api: ApiHarness;
let context: SetupContext;
let env: Record<string, string>;
let ownerId: string;
let identifierKey: Parameters<typeof recoverOwner>[1];

beforeAll(async () => {
  api = await ApiHarness.start({ authEnv });
  env = {
    ...authEnv,
    NODE_ENV: 'test',
    TRUST_PROXY: 'false',
    DATABASE_URL: api.sandbox.appUrl(),
    REDIS_URL: 'redis://127.0.0.1:6379',
    AUTH_ARGON2_MEMORY_KIB: '19456',
    AUTH_ARGON2_TIME_COST: '2',
  };
  context = await openSetupContext(env);
  identifierKey = loadAuthConfig(env).identifierKey;
  ({ operatorId: ownerId } = await createFirstOwner(context, {
    organizationName: CLUB,
    currency: 'PHP',
    timeZone: 'Asia/Manila',
    defaultLocale: 'en',
    username: OWNER,
    displayName: 'First Owner',
    password: PASSWORD,
  }));
});

afterAll(async () => {
  await context?.database.close();
  await api?.close();
});

/** A pretend terminal that types the next answer each time a prompt appears, then closes. */
async function command(answers: readonly string[], commandEnv = env) {
  const queue = [...answers];
  const raw: boolean[] = [];
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: (mode: boolean) => void raw.push(mode),
  });
  const output = Object.assign(new PassThrough(), { isTTY: true });
  const errors = new PassThrough();
  let written = '';
  let failed = '';
  output.on('data', (c: Buffer) => {
    written += c.toString();
    if (!c.toString().endsWith(': ')) return;
    setImmediate(() => {
      const next = queue.shift();
      if (next === undefined) input.end();
      else input.write(`${next}\r`);
    });
  });
  errors.on('data', (c: Buffer) => (failed += c.toString()));
  const code = await recoverOwnerCommand([], commandEnv, { input, output, errors });
  return { code, raw, output: written, errors: failed, unused: queue.length };
}

const GOOD = [OWNER, CLUB, TEMPORARY, TEMPORARY, 'yes'];

const state = async () => ({
  operators: await api.query(
    `SELECT id, password_hash, status, must_change_password, must_change_by, auth_version, version
     FROM operators ORDER BY id`,
  ),
  assignments: await api.query('SELECT * FROM operator_assignments ORDER BY id'),
  sessions: await api.query('SELECT id, revoked_at FROM operator_sessions ORDER BY id'),
  attempts: await api.query('SELECT count(*)::int AS n FROM login_attempts'),
  audit: await api.query('SELECT count(*)::int AS n FROM audit_log'),
});

const login = (password: string, username = OWNER) =>
  api.request('POST', '/auth/login', { body: { username, password } });

describe('refusals change nothing', () => {
  let other: { username: string };
  beforeAll(async () => {
    // Every permission-bearing operator but no Owner set.
    other = await api.createOperator({ assignments: [{ permissions: ['operators.manage'] }] });
  });

  it.each([
    ['an unknown user', () => ['nobody.here'], 'no owner with that user name'],
    ['an operator who is not an owner', () => [other.username], 'no owner with that user name'],
    ['another organization name', () => [OWNER, CLUB.toLowerCase()], 'not the organization name'],
    ['a name with a space more', () => [OWNER, `${CLUB} `], 'not the organization name'],
    ['the answer no', () => [OWNER, CLUB, TEMPORARY, TEMPORARY, 'no'], 'Not confirmed'],
    ['a closed input', () => [OWNER, CLUB, TEMPORARY], 'Cancelled'],
    ['Ctrl+C', () => [OWNER, CLUB, TEMPORARY, TEMPORARY, '\x03'], 'Cancelled'],
  ])('%s', async (_name, answers, message) => {
    const before = await state();
    const result = await command(answers());
    expect(result.code).toBe(1);
    expect(result.errors).toContain(message);
    expect(result.errors).not.toContain(TEMPORARY);
    expect(result.output).not.toContain(TEMPORARY);
    expect(result.unused).toBe(0);
    expect(result.raw).toEqual([true, false]);
    expect(await state()).toEqual(before);
  });

  it('the function itself refuses too: not an owner, wrong name, weak password', async () => {
    const before = await state();
    const good = { username: OWNER, organizationName: CLUB, temporaryPassword: TEMPORARY };
    for (const bad of [
      { username: other.username },
      { username: 'nobody.here' },
      { organizationName: 'Another Club' },
      { temporaryPassword: 'password123' },
      { temporaryPassword: OWNER },
    ]) {
      await expect(recoverOwner(context, identifierKey, { ...good, ...bad })).rejects.toThrow(
        SetupRefusedError,
      );
    }
    expect(await state()).toEqual(before);
  });

  it('a failed audit entry rolls everything back', async () => {
    const before = await state();
    const record = context.audit.record.bind(context.audit);
    const spy = vi.spyOn(context.audit, 'record').mockImplementation((tx, actor, entry) => {
      // The last entry, after the password and the unlock marker were written.
      if (entry.action === 'operator.login_unlocked') throw new Error('boom');
      return record(tx, actor, entry);
    });
    await expect(
      recoverOwner(context, identifierKey, {
        username: OWNER,
        organizationName: CLUB,
        temporaryPassword: TEMPORARY,
      }),
    ).rejects.toThrow('boom');
    spy.mockRestore();
    expect(await state()).toEqual(before);
  });
});

describe('without an owner', () => {
  it('refuses before any question and creates nothing', async () => {
    const empty = await Sandbox.create();
    try {
      await empty.migrate(defaultMigrationsDir());
      const result = await command(GOOD, { ...env, DATABASE_URL: empty.appUrl() });
      expect(result.code).toBe(1);
      expect(result.errors).toContain('No owner exists');
      expect(result.unused).toBe(GOOD.length);
      expect(
        await empty.as(empty.superUrl(), (c) => rowsOf(c, 'SELECT id FROM operators')),
      ).toEqual([]);
    } finally {
      await empty.destroy();
    }
  });
});

describe('recovery', () => {
  it('lifts the lock, ends sessions, enables the account and forces a new password', async () => {
    const signedIn = await login(PASSWORD);
    expect(signedIn.status).toBe(200);
    const oldToken = signedIn.json?.accessToken as string;
    for (let i = 0; i < 5; i++) expect((await login('wrong password here')).status).toBe(401);
    expect((await login(PASSWORD)).status).toBe(429);
    await api.query(
      `UPDATE operators SET status = 'disabled', must_change_password = true, must_change_by = now()
       WHERE id = $1`,
      [ownerId],
    );
    const before = await state();

    // The user name is found whatever its case; a weak or mistyped password is asked again.
    const result = await command([
      ` ${OWNER.toUpperCase()} `,
      CLUB,
      'short',
      TEMPORARY,
      'something else entirely',
      TEMPORARY,
      TEMPORARY,
      'yes',
    ]);
    expect(result.code, result.errors).toBe(0);
    expect(result.raw).toEqual([true, false]);
    expect(result.output).toContain('disabled, will be enabled');
    expect(result.output).not.toContain(TEMPORARY);

    const [row] = await api.query(
      `SELECT status, must_change_password, auth_version, password_hash,
              extract(epoch FROM must_change_by - now()) / 3600 AS hours
       FROM operators WHERE id = $1`,
      [ownerId],
    );
    expect(row).toMatchObject({ status: 'active', must_change_password: true });
    expect(Number(row?.hours)).toBeGreaterThan(71.9);
    expect(Number(row?.hours)).toBeLessThanOrEqual(72);
    expect(row?.password_hash).toMatch(/^\$argon2id\$/);
    const earlier = before.operators.find((o) => o.id === ownerId);
    expect(Number(row?.auth_version)).toBeGreaterThan(Number(earlier?.auth_version));
    expect(
      await api.query(
        'SELECT 1 FROM operator_sessions WHERE operator_id = $1 AND revoked_at IS NULL',
        [ownerId],
      ),
    ).toEqual([]);
    expect((await state()).assignments).toEqual(before.assignments);
    expect((await api.request('GET', '/auth/me', { token: oldToken })).status).toBe(401);

    const audit = await api.query(
      `SELECT action, app, actor_type, actor_id, reason, entity_id, changes::text AS changes
       FROM audit_log ORDER BY id DESC LIMIT 3`,
    );
    expect(audit.map((a) => a.action).reverse()).toEqual([
      'operator.enabled',
      'operator.password_reset',
      'operator.login_unlocked',
    ]);
    for (const entry of audit) {
      expect(entry).toMatchObject({
        app: 'server',
        actor_type: 'system',
        actor_id: null,
        reason: recoveryReason(),
        entity_id: ownerId,
      });
      expect(entry.changes).not.toContain(TEMPORARY);
      expect(entry.changes).not.toContain('argon2');
    }
    // Disabling the account had already ended the sign-in above.
    expect(audit[1]?.changes).toMatch(/"sessionsRevokedCount"[^}]*"new": ?0\b/);

    // The lock is gone: the old password is simply wrong, the temporary one signs in.
    expect((await login(PASSWORD)).status).toBe(401);
    const temporary = await login(TEMPORARY);
    expect(temporary.status, temporary.text).toBe(200);
    expect(temporary.json?.operator).toMatchObject({ mustChangePassword: true });
    const token = temporary.json?.accessToken as string;
    expect((await api.request('GET', '/operators', { token })).status).toBe(403);
    const changed = await api.request('POST', '/auth/change-password', {
      token,
      body: { currentPassword: TEMPORARY, newPassword: CHOSEN },
    });
    expect(changed.status, changed.text).toBe(204);
    const after = await login(CHOSEN);
    expect(after.json?.operator).toMatchObject({ mustChangePassword: false });
    expect(api.capture.text).not.toContain(TEMPORARY);
  });

  it('of an active owner writes no enabled entry, and works a second time', async () => {
    const enabled = async () =>
      (await api.query("SELECT 1 FROM audit_log WHERE action = 'operator.enabled'")).length;
    const before = await enabled();
    expect((await login(CHOSEN)).status).toBe(200);
    const live = (
      await api.query(
        'SELECT id FROM operator_sessions WHERE operator_id = $1 AND revoked_at IS NULL',
        [ownerId],
      )
    ).length;
    expect(live).toBeGreaterThan(0);
    const result = await command(GOOD);
    expect(result.code, result.errors).toBe(0);
    expect(await enabled()).toBe(before);
    const [reset] = await api.query(
      `SELECT changes -> 'sessionsRevokedCount' ->> 'new' AS n FROM audit_log
       WHERE action = 'operator.password_reset' ORDER BY id DESC LIMIT 1`,
    );
    expect(Number(reset?.n)).toBe(live);
    expect((await login(TEMPORARY)).status).toBe(200);
  });
});
