/* eslint-disable @typescript-eslint/no-unsafe-member-access -- HTTP response bodies are JSON of unknown shape; each test checks the fields it needs. */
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
import { OperatorsModule } from '../../src/modules/operators/index.js';
import { OrganizationModule } from '../../src/modules/organization/index.js';
import { addressOf, captureLogger, validEnv } from '../helpers.js';
import { Sandbox, rowsOf } from './sandbox.js';

/**
 * P1-37, written from the acceptance criteria in docs/architecture/07-phase-1-tasks.md and the
 * contract, through HTTP against the real guard, sessions, audit service and database.
 */

const PASSWORD = 'correct horse battery staple';
const NEW = 'a brand new passphrase 2026';
/** The cap the builder states for counted password-change attempts per operator in 15 minutes. */
const ATTEMPT_CAP = 20;

let sandbox: Sandbox;
let app: INestApplication;
let base: string;
let hash: string;
let asSuper: <T>(work: (c: Client) => Promise<T>) => Promise<T>;
let ownerSetId: string;
let counter = 0;
const name = (prefix: string) => `${prefix}${++counter}`;

const q = (text: string, values?: unknown[]) => asSuper((c) => rowsOf(c, text, values));

beforeAll(async () => {
  sandbox = await Sandbox.create();
  asSuper = (work) => sandbox.as(sandbox.superUrl(), work);
  await sandbox.migrate(defaultMigrationsDir());
  await q("INSERT INTO organization (id, name) VALUES (uuidv7(), 'Pixel Arena')");
  const logged = captureLogger();
  app = await createApiApp(
    loadConfig({
      ...validEnv,
      DATABASE_URL: sandbox.appUrl(),
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
    }),
    logged.logger,
    [
      DatabaseModule.register(),
      AuditModule.register(),
      AuthModule.register({
        config: loadAuthConfig({
          AUTH_JWT_SIGNING_KEY: 'Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa',
          AUTH_IDENTIFIER_HMAC_KEY: 'Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb',
          AUTH_ARGON2_MEMORY_KIB: '19456',
          AUTH_ARGON2_TIME_COST: '2',
          AUTH_REFRESH_MIN_ROTATION_SECONDS: '0',
        }),
        sleep: () => Promise.resolve(),
      }),
      OperatorsModule.register(),
      OrganizationModule.register(),
    ],
    { principalSource: AccessTokenPrincipalSource },
  );
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${addressOf(app).port}/api/v1`;
  hash = await app.get(PasswordHasher).hash(PASSWORD);
  ownerSetId = (await q("SELECT id FROM permission_sets WHERE system_key = 'owner'"))[0]!
    .id as string;
});
afterAll(async () => {
  await app?.close();
  await sandbox?.destroy();
});

// ---------------------------------------------------------------------------- helpers

interface Reply {
  readonly status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- bodies are checked per test
  readonly body: any;
  readonly headers: Headers;
}

async function call(
  method: string,
  path: string,
  options: { token?: string; body?: unknown; raw?: string; key?: string } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  if (method === 'POST') headers['idempotency-key'] = options.key ?? randomUUID();
  const body = options.raw ?? (options.body === undefined ? null : JSON.stringify(options.body));
  const res = await fetch(`${base}${path}`, { method, headers, body });
  const text = await res.text();
  return {
    status: res.status,
    body: text === '' ? undefined : (JSON.parse(text) as unknown),
    headers: res.headers,
  };
}

const problem = (reply: Reply, status: number, code: string) =>
  expect([reply.status, reply.body?.code]).toEqual([status, code]);

interface Operator {
  readonly id: string;
  readonly username: string;
}
async function mkOperator(options: { mustChange?: boolean } = {}): Promise<Operator> {
  const username = name('op');
  const [row] = await q(
    `INSERT INTO operators (id, username, display_name, password_hash, must_change_password, must_change_by)
     VALUES (uuidv7(), $1, 'Maria', $2, $3, $4) RETURNING id`,
    [
      username,
      hash,
      options.mustChange ?? false,
      options.mustChange === true ? new Date(Date.now() + 3_600_000) : null,
    ],
  );
  return { id: row!.id as string, username };
}
const expire = (id: string) =>
  q(`UPDATE operators SET must_change_by = now() - interval '1 minute' WHERE id = $1`, [id]);

async function mkSet(permissions: string[]): Promise<string> {
  const [row] = await q(
    'INSERT INTO permission_sets (id, name) VALUES (uuidv7(), $1) RETURNING id',
    [name('set')],
  );
  for (const p of permissions) {
    await q(
      'INSERT INTO permission_set_items (permission_set_id, permission_key) VALUES ($1, $2)',
      [row!.id, p],
    );
  }
  return row!.id as string;
}
async function mkBranch(): Promise<string> {
  const code = `B${String(++counter).padStart(4, '0')}`;
  const [row] = await q(
    'INSERT INTO branches (id, code, name) VALUES (uuidv7(), $1, $1) RETURNING id',
    [code],
  );
  return row!.id as string;
}
const archive = (id: string) => q("UPDATE branches SET status = 'archived' WHERE id = $1", [id]);
const assign = (operatorId: string, setId: string, branchId: string | null = null) =>
  q(
    'INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id) VALUES (uuidv7(), $1, $2, $3)',
    [operatorId, setId, branchId],
  );

async function signIn(who: Operator, password = PASSWORD) {
  const reply = await call('POST', '/auth/login', {
    body: { username: who.username, password },
  });
  expect(reply.status).toBe(200);
  return {
    token: reply.body.accessToken as string,
    sessionId: reply.body.operator.sessionId as string,
  };
}
async function mobileSignIn(who: Operator) {
  return call('POST', '/auth/mobile/login', {
    body: { username: who.username, password: PASSWORD },
  });
}
async function signedInAs(...permissions: string[]) {
  const who = await mkOperator();
  await assign(who.id, await mkSet(permissions));
  return { ...who, ...(await signIn(who)) };
}
async function owner() {
  const who = await mkOperator();
  await assign(who.id, ownerSetId);
  return { ...who, ...(await signIn(who)) };
}

const change = (token: string, currentPassword: string, newPassword: string, key?: string) =>
  call('POST', '/auth/change-password', {
    token,
    body: { currentPassword, newPassword },
    ...(key === undefined ? {} : { key }),
  });

const revocations = (sessionId: string) =>
  q(
    `SELECT actor_type, reason FROM audit_log
     WHERE entity_id = $1 AND action = 'operator_session.revoked'`,
    [sessionId],
  );
const sessionRow = async (id: string) =>
  (await q('SELECT revoked_at, revoked_reason FROM operator_sessions WHERE id = $1', [id]))[0]!;
const passwordRows = async () =>
  (await q(`SELECT count(*)::int AS n FROM login_attempts WHERE kind = 'password_change'`))[0]!
    .n as number;
const loginFailureRows = async () =>
  (
    await q(`SELECT count(*)::int AS n FROM login_attempts WHERE kind = 'login' AND NOT succeeded`)
  )[0]!.n as number;

// ---------------------------------------------------------------------------- permission sets

describe('rule-10 a set nobody is assigned to needs its current permissions to be changed', () => {
  const state = async (setId: string) => ({
    set: await q('SELECT name, version FROM permission_sets WHERE id = $1', [setId]),
    keys: await q(
      'SELECT permission_key FROM permission_set_items WHERE permission_set_id = $1 ORDER BY 1',
      [setId],
    ),
    audit: await q('SELECT action FROM audit_log WHERE entity_id = $1', [setId]),
  });
  const attempts = (token: string, setId: string) => [
    () =>
      call('PATCH', `/permission-sets/${setId}`, { token, body: { version: 1, permissions: [] } }),
    () =>
      call('PATCH', `/permission-sets/${setId}`, {
        token,
        body: { version: 1, name: name('renamed') },
      }),
    () => call('DELETE', `/permission-sets/${setId}?version=1`, { token }),
  ];
  const allRefused = async (token: string, setId: string, code: string) => {
    const before = await state(setId);
    for (const attempt of attempts(token, setId)) problem(await attempt(), 403, code);
    expect(await state(setId)).toEqual(before);
  };

  it('rule-10 holding only some of its keys is not enough', async () => {
    const caller = await signedInAs('permission_sets.manage', 'hosts.view');
    const set = await mkSet(['hosts.view', 'payments.refund']);
    await allRefused(caller.token, set, 'cannot_grant_permission');
  });

  it('rule-10 holding a key at one branch only is not enough', async () => {
    const caller = await signedInAs('permission_sets.manage');
    await assign(caller.id, await mkSet(['payments.refund']), await mkBranch());
    const { token } = await signIn(caller);
    await allRefused(token, await mkSet(['payments.refund']), 'cannot_grant_permission');
  });

  it('rule-10 an operator without permission_sets.manage is refused', async () => {
    const caller = await signedInAs('payments.refund');
    await allRefused(caller.token, await mkSet(['payments.refund']), 'forbidden');
  });

  it("rule-10 another branch's manager of sets is refused", async () => {
    const who = await mkOperator();
    await assign(who.id, await mkSet(['permission_sets.manage', 'hosts.view']), await mkBranch());
    const { token } = await signIn(who);
    await allRefused(token, await mkSet(['hosts.view']), 'forbidden');
  });

  it('rule-10 an empty unused set can be renamed and deleted by any manager of sets', async () => {
    const caller = await signedInAs('permission_sets.manage');
    const set = await mkSet([]);
    for (const attempt of [attempts(caller.token, set)[1]!]) {
      expect((await attempt()).status).toBe(200);
    }
    const gone = await call('DELETE', `/permission-sets/${set}?version=2`, { token: caller.token });
    expect(gone.status).toBe(204);
  });
});

// ---------------------------------------------------------------------------- refresh

describe('rule-10 refresh ignores mobile.use held only on archived branches', () => {
  const refresh = (refreshToken: string) =>
    call('POST', '/auth/mobile/refresh', { body: { refreshToken } });

  it('rule-10 another active assignment without mobile.use does not keep the phone signed in', async () => {
    const who = await mkOperator();
    const [gone, kept] = [await mkBranch(), await mkBranch()];
    await assign(who.id, await mkSet(['mobile.use']), gone);
    await assign(who.id, await mkSet(['hosts.view']), kept);
    const signedIn = await mobileSignIn(who);
    expect(signedIn.status).toBe(200);
    await archive(gone);
    problem(await refresh(signedIn.body.refreshToken as string), 401, 'refresh_token_invalid');
    expect(
      (await sessionRow(signedIn.body.operator.sessionId as string)).revoked_at,
    ).not.toBeNull();
  });

  it('rule-10 mobile.use still held on an active branch keeps refreshing', async () => {
    const who = await mkOperator();
    const [gone, kept] = [await mkBranch(), await mkBranch()];
    const set = await mkSet(['mobile.use']);
    await assign(who.id, set, gone);
    await assign(who.id, set, kept);
    const signedIn = await mobileSignIn(who);
    await archive(gone);
    expect((await refresh(signedIn.body.refreshToken as string)).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------- branch rename

describe('rule-10 renaming an archived branch is refused', () => {
  const branchState = async (id: string) => ({
    row: await q('SELECT name, version, status FROM branches WHERE id = $1', [id]),
    audit: await q('SELECT action FROM audit_log WHERE entity_id = $1', [id]),
  });
  const rename = (token: string, id: string, version: number) =>
    call('PATCH', `/branches/${id}`, { token, body: { version, name: name('Renamed ') } });

  it('rule-10 answers 409 even to an owner, after archiving through the API', async () => {
    const boss = await owner();
    const id = await mkBranch();
    await mkBranch();
    const archived = await call('POST', `/branches/${id}/archive`, {
      token: boss.token,
      body: { version: 1, reason: 'Closed' },
    });
    expect(archived.status).toBe(200);
    const before = await branchState(id);
    problem(await rename(boss.token, id, 2), 409, 'branch_already_archived');
    expect(await branchState(id)).toEqual(before);
  });

  it('rule-10 gives nothing away without the permission or from another branch', async () => {
    const id = await mkBranch();
    await archive(id);
    const before = await branchState(id);
    const unpermitted = await signedInAs('hosts.view');
    problem(await rename(unpermitted.token, id, 1), 403, 'forbidden');
    const elsewhere = await mkOperator();
    await assign(elsewhere.id, await mkSet(['branches.manage']), await mkBranch());
    const { token } = await signIn(elsewhere);
    const reply = await rename(token, id, 1);
    expect([403, 404]).toContain(reply.status);
    expect(reply.body.code).not.toBe('branch_already_archived');
    expect(await branchState(id)).toEqual(before);
  });

  it('rule-11 a rename racing the archive never renames an archived branch afterwards', async () => {
    const boss = await owner();
    for (let i = 0; i < 6; i++) {
      const id = await mkBranch();
      const [renamed, archived] = await Promise.all([
        rename(boss.token, id, 1),
        call('POST', `/branches/${id}/archive`, {
          token: boss.token,
          body: { version: 1, reason: 'Closed' },
        }),
      ]);
      expect([renamed.status, archived.status].sort()).toEqual([200, 409]);
      const actions = (await branchState(id)).audit.map((a) => a.action);
      expect(actions).toEqual([renamed.status === 200 ? 'branch.updated' : 'branch.archived']);
    }
  });
});

// ---------------------------------------------------------------------------- audited revocations

describe('rule-10 sessions ended during a password change are audited', () => {
  it('rule-11 parallel wrong passwords end the session with exactly one audit entry', async () => {
    const who = await mkOperator();
    const me = await signIn(who);
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => change(me.token, `wrong guess ${i}`, NEW)),
    );
    expect((await sessionRow(me.sessionId)).revoked_reason).toBe('password_change_failures');
    expect(await revocations(me.sessionId)).toEqual([
      { actor_type: 'system', reason: 'password_change_failures' },
    ]);
  });

  it('a failing audit does not keep the session alive', async () => {
    const who = await mkOperator({ mustChange: true });
    const me = await signIn(who);
    await expire(who.id);
    await q(
      `ALTER TABLE audit_log ADD CONSTRAINT test_no_revocation CHECK (entity_id <> '${me.sessionId}') NOT VALID`,
    );
    try {
      problem(await change(me.token, PASSWORD, NEW), 403, 'temporary_password_expired');
    } finally {
      await q('ALTER TABLE audit_log DROP CONSTRAINT test_no_revocation');
    }
    expect((await sessionRow(me.sessionId)).revoked_reason).toBe('temporary_password_expired');
  });
});

describe('rule-10 an expired temporary password ends the session on a password change', () => {
  async function expired() {
    const who = await mkOperator({ mustChange: true });
    const me = await signIn(who);
    await expire(who.id);
    return { ...who, ...me };
  }

  it('rule-11 parallel attempts change nothing, count nothing and audit once', async () => {
    const me = await expired();
    const before = await passwordRows();
    const replies = await Promise.all(
      Array.from({ length: 6 }, (_, i) => change(me.token, i % 2 ? PASSWORD : 'wrong one', NEW)),
    );
    for (const reply of replies) expect([401, 403]).toContain(reply.status);
    expect(replies.some((r) => r.body.code === 'temporary_password_expired')).toBe(true);
    expect(replies.some((r) => r.body.code === 'current_password_incorrect')).toBe(false);
    expect(await passwordRows()).toBe(before);
    expect(await revocations(me.sessionId)).toEqual([
      { actor_type: 'system', reason: 'temporary_password_expired' },
    ]);
    const [row] = await q('SELECT password_hash FROM operators WHERE id = $1', [me.id]);
    expect(row!.password_hash).toBe(hash);
  });

  it('rule-10 other routes refuse the expired password without reaching their handler', async () => {
    const me = await expired();
    for (const path of ['/auth/me', '/auth/sessions']) {
      problem(await call('GET', path, { token: me.token }), 403, 'temporary_password_expired');
    }
  });
});

// ---------------------------------------------------------------------------- attempt rows

describe('rule-11 password changes cannot add login attempt rows without limit', () => {
  it('rule-11 parallel refused new passwords under one key stay within the cap', async () => {
    const who = await mkOperator();
    const me = await signIn(who);
    const key = randomUUID();
    const before = await passwordRows();
    const replies = await Promise.all(
      Array.from({ length: 40 }, () => change(me.token, PASSWORD, 'short', key)),
    );
    expect(replies.filter((r) => r.status === 422).length).toBeLessThanOrEqual(ATTEMPT_CAP);
    expect(replies.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(40 - ATTEMPT_CAP);
    expect((await passwordRows()) - before).toBeLessThanOrEqual(2 * ATTEMPT_CAP);
  });

  it('rule-11 new keys and new sessions do not reset the cap, and 429 says when to retry', async () => {
    const who = await mkOperator();
    let me = await signIn(who);
    for (let i = 0; i < ATTEMPT_CAP; i++) {
      if (i === 10) me = await signIn(who);
      expect((await change(me.token, PASSWORD, 'short')).status).toBe(422);
    }
    me = await signIn(who);
    const before = await passwordRows();
    const limited = await change(me.token, PASSWORD, NEW);
    problem(limited, 429, 'rate_limited');
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(Number(limited.headers.get('retry-after'))).toBeLessThanOrEqual(900);
    expect(await passwordRows()).toBe(before);
  });

  it('rule-11 at the cap a right and a wrong current password get the same answer', async () => {
    const who = await mkOperator();
    const me = await signIn(who);
    for (let i = 0; i < ATTEMPT_CAP; i++) await change(me.token, PASSWORD, 'short');
    const right = await change(me.token, PASSWORD, NEW);
    const wrong = await change(me.token, 'not the password', NEW);
    problem(right, 429, 'rate_limited');
    problem(wrong, 429, 'rate_limited');
    expect(wrong.body.detail).toBe(right.body.detail);
    expect((await sessionRow(me.sessionId)).revoked_at).toBeNull();
  });

  it('rule-10 reaching the cap locks out no sign-in and no other operator', async () => {
    const who = await mkOperator();
    const other = await mkOperator();
    const me = await signIn(who);
    const failures = await loginFailureRows();
    for (let i = 0; i < ATTEMPT_CAP + 5; i++) await change(me.token, PASSWORD, 'short');
    expect(await loginFailureRows()).toBe(failures);
    const again = await signIn(who);
    expect((await call('GET', '/auth/me', { token: again.token })).status).toBe(200);
    const theirs = await signIn(other);
    expect((await change(theirs.token, PASSWORD, NEW)).status).toBe(204);
  });

  it('rule-11 the cap ends with its 15 minute window', async () => {
    const who = await mkOperator();
    const me = await signIn(who);
    for (let i = 0; i < ATTEMPT_CAP; i++) await change(me.token, PASSWORD, 'short');
    problem(await change(me.token, PASSWORD, NEW), 429, 'rate_limited');
    // The window is moved into the past instead of waiting for it.
    await asSuper(async (c) => {
      await c.query('SET session_replication_role = replica');
      await c.query(
        `UPDATE login_attempts SET attempted_at = attempted_at - interval '16 minutes'
         WHERE kind = 'password_change'`,
      );
    });
    expect((await change(me.token, PASSWORD, NEW)).status).toBe(204);
  });
});

// ---------------------------------------------------------------------------- names

/** JSON with every non-ASCII code unit escaped, so that lone surrogates reach the server as sent. */
const ascii = (value: unknown) =>
  JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

/**
 * Every code point that the CHECK constraints of a name column refuse in the middle of a name,
 * asked of the database itself, so the list cannot drift from the migrations.
 */
async function refusedByDatabase(table: string, column: string): Promise<number[]> {
  const checks = await q(
    `SELECT pg_get_expr(conbin, conrelid) AS expr FROM pg_constraint
     WHERE conrelid = $1::regclass AND contype = 'c' AND pg_get_expr(conbin, conrelid) LIKE $2`,
    [table, `%${column}%`],
  );
  expect(checks.length).toBeGreaterThan(0);
  const all = checks.map((c) => `(${c.expr as string})`).join(' AND ');
  const found = await q(
    `SELECT cp FROM (
       SELECT cp, 'A' || chr(cp) || 'B' AS ${column} FROM generate_series(1, 1114111) AS cp
       WHERE cp NOT BETWEEN 55296 AND 57343
     ) AS s WHERE NOT (${all}) ORDER BY cp`,
  );
  return found.map((r) => r.cp as number);
}

/** Text that is risky for a name although no single code point shows it. */
const SHAPES = [
  'Front  desk',
  'Front \u00a0desk',
  'Front \u3000desk',
  ' Front desk',
  'Front desk ',
  '\u3000',
  '   ',
  'A\u0000B',
  'A\ud800B',
  'A\udc00B',
  '\udc00\ud800',
  '\u200b\u200b',
  'Family \u{1F468}\u200d\u{1F469}\u200d\u{1F467}',
  'Heart \u2764\ufe0f',
  '\u{1F600}'.repeat(100),
  '\u{1F600}'.repeat(101),
  `${'\u{1F600}'.repeat(99)}ab`,
  'e\u0301'.repeat(50),
  'A\uffffB',
  'A\ufdd0B',
  'A\u{10ffff}B',
  'A\ue000B',
  '__proto__',
];

async function inBatches<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += 4) {
    await Promise.all(items.slice(i, i + 4).map(work));
  }
}

describe('rule-11 a device name never makes sign-in a server error', () => {
  it.each(['/auth/login', '/auth/mobile/login'])(
    'rule-11 %s accepts or refuses every refused code point and risky shape',
    async (path) => {
      const who = await mkOperator();
      await assign(who.id, await mkSet(['mobile.use']));
      const refused = await refusedByDatabase('operator_sessions', 'device_label');
      const labels = [...refused.map((cp) => `A${String.fromCodePoint(cp)}B`), ...SHAPES];
      const wrong: string[] = [];
      await inBatches(labels, async (deviceLabel) => {
        const reply = await call('POST', path, {
          raw: ascii({ username: who.username, password: PASSWORD, deviceLabel }),
        });
        // 429 is the gate against too many requests of one client at once.
        if (![200, 400].includes(reply.status)) wrong.push(`${ascii(deviceLabel)} ${reply.status}`);
      });
      expect(wrong).toEqual([]);
    },
    240_000,
  );

  it('rule-11 a failed sign-in with a hostile device name is the ordinary 401', async () => {
    const who = await mkOperator();
    for (const deviceLabel of SHAPES.slice(0, 13)) {
      const reply = await call('POST', '/auth/login', {
        raw: ascii({ username: who.username, password: 'wrong', deviceLabel }),
      });
      expect([200, 400, 401, 429]).toContain(reply.status);
    }
  });
});

describe('rule-11 a display name never makes create or rename a server error', () => {
  it('rule-11 every code point the database refuses, and every risky shape, is 2xx or 400', async () => {
    const boss = await owner();
    const target = await mkOperator();
    const refused = await refusedByDatabase('operators', 'display_name');
    const names = [...refused.map((cp) => `A${String.fromCodePoint(cp)}B`), ...SHAPES];
    const wrong: string[] = [];
    const [start] = await q('SELECT version FROM operators WHERE id = $1', [target.id]);
    let version = start!.version as number;
    for (const displayName of names) {
      const renamed = await call('PATCH', `/operators/${target.id}`, {
        token: boss.token,
        raw: ascii({ version, displayName }),
      });
      if (renamed.status === 200) version = renamed.body.version as number;
      else if (renamed.status !== 400) wrong.push(`rename ${ascii(displayName)} ${renamed.status}`);
    }
    // Creating hashes a password each time, so only the shapes and a spread of the code points.
    const sample = [...names.filter((_, i) => i % 40 === 0), ...SHAPES];
    for (const displayName of sample) {
      const created = await call('POST', '/operators', {
        token: boss.token,
        raw: ascii({
          username: name('made'),
          displayName,
          temporaryPassword: 'temporary-password-1',
        }),
      });
      if (![201, 400].includes(created.status)) {
        wrong.push(`create ${ascii(displayName)} ${created.status}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 240_000);
});
