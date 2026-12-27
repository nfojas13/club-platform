import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { addressOf } from '../helpers.js';
import { SocketClient } from '../socket-client.js';
import { ApiHarness, PASSWORD, type SignedIn } from './api-harness.js';
import { rowsOf, Sandbox } from './sandbox.js';

/** Web idle sign-out (ADR 0021): the builder's basic tests. Times are set, never waited for. */

const ORIGIN = 'https://manager.example.com';
const EXEMPT = 'operators.idle_signout_exempt';

let h: ApiHarness;

beforeAll(async () => {
  h = await ApiHarness.start({ authEnv: { AUTH_ALLOWED_ORIGINS: ORIGIN } });
  await h.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Idle Club')`);
});

afterAll(async () => {
  await h?.close();
});

/** Sets the last activity of the operator's sessions to `seconds` ago. */
async function idleFor(operatorId: string, seconds: number): Promise<void> {
  await h.query(
    `UPDATE operator_sessions SET last_activity_at = now() - make_interval(secs => $2)
     WHERE operator_id = $1`,
    [operatorId, seconds],
  );
}

const PAST = 30 * 60 + 61;

const sessionsOf = (operatorId: string) =>
  h.query(
    `SELECT id, revoked_reason FROM operator_sessions WHERE operator_id = $1 ORDER BY created_at, id`,
    [operatorId],
  );

async function idleAudits(operatorId: string): Promise<number> {
  const rows = await h.query(
    `SELECT count(*)::int AS n FROM audit_log a JOIN operator_sessions s ON s.id = a.entity_id
     WHERE s.operator_id = $1 AND a.action = 'operator_session.revoked'
       AND a.reason = 'idle_timeout' AND a.actor_type = 'system'`,
    [operatorId],
  );
  return rows[0]?.n as number;
}

async function owner(): Promise<SignedIn> {
  const operator = await h.createOperator();
  await h.query(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
     SELECT uuidv7(), $1, id, NULL FROM permission_sets WHERE system_key = 'owner'`,
    [operator.id],
  );
  return h.signIn(operator);
}

const me = (as: SignedIn) => h.request('GET', '/auth/me', { token: as.token });
const signal = (as: SignedIn) => h.request('POST', '/auth/activity', { token: as.token });
const read = (as: SignedIn) => h.request('GET', '/auth/activity', { token: as.token });

describe('the activity signal', () => {
  it('moves the last activity; a read and other requests do not', async () => {
    const as = await h.signedInOperator();
    await idleFor(as.id, 1000);
    const before = (await read(as)).json;
    expect(before).toMatchObject({ applies: true, timeoutSeconds: 1800 });
    expect(before?.remainingSeconds as number).toBeLessThanOrEqual(860);
    expect((await me(as)).status).toBe(200);
    expect(((await read(as)).json?.remainingSeconds as number) <= 860).toBe(true);
    expect((await signal(as)).json).toEqual({
      applies: true,
      timeoutSeconds: 1800,
      remainingSeconds: 1860,
    });
  });

  it('just inside the limit is live; past it everything is 401 and one audit entry is written', async () => {
    const as = await h.signedInOperator();
    await idleFor(as.id, 30 * 60 + 55);
    expect((await me(as)).status).toBe(200);
    await idleFor(as.id, PAST);
    const replies = await Promise.all([signal(as), me(as), read(as), me(as), signal(as)]);
    expect(replies.map((r) => r.status)).toEqual([401, 401, 401, 401, 401]);
    expect(await sessionsOf(as.id)).toMatchObject([{ revoked_reason: 'idle_timeout' }]);
    expect(await idleAudits(as.id)).toBe(1);
  });

  it('never applies to an exempt account or a mobile session', async () => {
    const exempt = await h.signedInOperator({ assignments: [{ permissions: [EXEMPT] }] });
    await idleFor(exempt.id, 100_000);
    expect((await signal(exempt)).json).toEqual({ applies: false, timeoutSeconds: 1800 });

    const operator = await h.createOperator({ assignments: [{ permissions: ['mobile.use'] }] });
    const login = await h.request('POST', '/auth/mobile/login', {
      body: { username: operator.username, password: PASSWORD },
    });
    const mobile = { ...operator, token: login.json?.accessToken as string };
    await idleFor(mobile.id, 100_000);
    expect((await read(mobile)).json).toEqual({ applies: false, timeoutSeconds: 1800 });
  });
});

describe('refresh, lists and the session cap', () => {
  it('refuses a refresh, clears the cookie, rotates nothing and reports no reuse', async () => {
    const operator = await h.createOperator();
    const login = await h.request('POST', '/auth/login', {
      body: { username: operator.username, password: PASSWORD },
    });
    const cookie = login.headers.getSetCookie()[0] as string;
    expect(cookie).not.toMatch(/Max-Age|Expires/i);
    await idleFor(operator.id, PAST);
    const refresh = await h.request('POST', '/auth/refresh', {
      headers: {
        cookie: cookie.split(';')[0] as string,
        origin: ORIGIN,
        'x-requested-with': 'club-web',
      },
    });
    expect(refresh.status).toBe(401);
    expect(refresh.json?.code).toBe('refresh_token_invalid');
    expect(refresh.headers.getSetCookie()[0]).toContain('Max-Age=0');
    expect(await idleAudits(operator.id)).toBe(1);
    const retired = await h.query(
      `SELECT 1 FROM operator_session_retired_tokens r JOIN operator_sessions s ON s.id = r.session_id
       WHERE s.operator_id = $1`,
      [operator.id],
    );
    expect(retired).toEqual([]);
  });

  it('does not list or revoke an idle session, and sign-in ends it', async () => {
    const operator = await h.createOperator();
    const first = await h.signIn(operator);
    await idleFor(operator.id, PAST);
    const [stale] = await sessionsOf(operator.id);
    const second = await h.signIn(operator);
    expect(await idleAudits(operator.id)).toBe(1);
    const list = await h.request('GET', '/auth/sessions', { token: second.token });
    expect((list.json?.items as unknown[]).length).toBe(1);
    const revoke = await h.request('DELETE', `/auth/sessions/${stale?.id as string}`, {
      token: second.token,
    });
    expect(revoke.status).toBe(404);
    expect((await me(first)).status).toBe(401);
  });
});

describe('ending every session of an operator', () => {
  it.each([
    ['disable', 'disabled'],
    ['reset-password', 'password_reset'],
    ['revoke-all', 'revoked_by_operator'],
    ['change-password', 'password_changed'],
  ])('%s: an idle session ends as idle and is not counted', async (action, reason) => {
    const boss = await owner();
    const operator = await h.createOperator();
    await h.signIn(operator);
    await idleFor(operator.id, PAST);
    const [stale] = await sessionsOf(operator.id);
    // Signed in after the first went idle, without the sign-in cleaning it up first.
    await h.query('UPDATE operator_sessions SET last_activity_at = now() WHERE id = $1', [
      stale?.id,
    ]);
    const live = await h.signIn(operator);
    const other = await h.signIn(operator);
    await h.query(
      `UPDATE operator_sessions SET last_activity_at = now() - make_interval(secs => $2)
       WHERE id = $1`,
      [stale?.id, PAST],
    );
    const version = (await h.request('GET', `/operators/${operator.id}`, { token: boss.token }))
      .json?.version;
    const path = `/operators/${operator.id}`;
    const reply =
      action === 'disable'
        ? await h.request('POST', `${path}/disable`, {
            token: boss.token,
            body: { version, reason: 'left' },
          })
        : action === 'reset-password'
          ? await h.request('POST', `${path}/reset-password`, {
              token: boss.token,
              body: { version, temporaryPassword: 'another long passphrase 42' },
            })
          : action === 'revoke-all'
            ? await h.request('DELETE', `${path}/sessions`, { token: boss.token })
            : await h.request('POST', '/auth/change-password', {
                token: live.token,
                body: { currentPassword: PASSWORD, newPassword: 'another long passphrase 42' },
              });
    expect(reply.status, reply.text).toBeLessThan(300);
    expect(other.token).not.toBe(live.token);

    const sessions = await sessionsOf(operator.id);
    expect(sessions.map((s) => s.revoked_reason)).toEqual(
      action === 'change-password'
        ? ['idle_timeout', null, reason]
        : ['idle_timeout', reason, reason],
    );
    expect(await idleAudits(operator.id)).toBe(1);
    if (action !== 'change-password') {
      const [counted] = await h.query(
        `SELECT changes -> 'sessionsRevokedCount' ->> 'new' AS n FROM audit_log
         WHERE entity_id = $1 AND changes ? 'sessionsRevokedCount'`,
        [operator.id],
      );
      expect(counted?.n).toBe('2');
    }
  });
});

describe('the manager socket', () => {
  it('closes the socket of a session that becomes idle and says why', async () => {
    const as = await h.signedInOperator();
    const socket = await SocketClient.open(addressOf(h.app).port);
    expect((await socket.authenticate(as.token)).type).toBe('connection.authenticated');
    await idleFor(as.id, PAST);
    const revoked = await socket.next(10_000);
    expect(revoked).toMatchObject({
      type: 'operator_session.revoked',
      data: { reason: 'idle_timeout' },
    });
    expect(await socket.closed).toBe(4401);
    expect(await idleAudits(as.id)).toBe(1);
  });
});

describe('the setting and the exemption', () => {
  it('only an owner changes the limit; raising it revives no idle session', async () => {
    const boss = await owner();
    const manager = await h.signedInOperator({
      assignments: [{ permissions: ['organization.manage', 'organization.view'] }],
    });
    const current = (await h.request('GET', '/organization', { token: boss.token })).json;
    expect(current).toMatchObject({
      webIdleSignOutMinutes: 30,
      callerAccess: { changeWebIdleSignOut: true },
    });
    const patch = (as: SignedIn, body: Record<string, unknown>) =>
      h.request('PATCH', '/organization', {
        token: as.token,
        body: { version: current?.version, ...body },
      });
    expect((await patch(manager, { webIdleSignOutMinutes: 30 })).json?.code).toBe('owner_required');
    expect((await patch(boss, { webIdleSignOutMinutes: 4 })).status).toBe(400);
    expect((await patch(boss, { webIdleSignOutMinutes: '60' })).status).toBe(400);

    const sleeper = await h.signedInOperator();
    await idleFor(sleeper.id, PAST);
    const changed = await patch(boss, { webIdleSignOutMinutes: 60 });
    expect(changed.json).toMatchObject({ webIdleSignOutMinutes: 60 });
    expect((await me(sleeper)).status).toBe(401);
    expect(await idleAudits(sleeper.id)).toBe(1);
    await h.query('UPDATE organization SET web_idle_sign_out_minutes = 30');
  });

  it('an owner gives the exemption without holding it; nobody else can, and no idle session comes back', async () => {
    const boss = await owner();
    const mine = await h.request('GET', '/auth/me', { token: boss.token });
    expect(mine.text).not.toContain(EXEMPT);

    const holder = await h.signedInOperator({
      assignments: [{ permissions: [EXEMPT, 'permission_sets.manage', 'operators.manage'] }],
    });
    const refused = await h.request('POST', '/permission-sets', {
      token: holder.token,
      body: { name: 'Displays by a manager', permissions: [EXEMPT] },
    });
    expect(refused.json?.code).toBe('cannot_grant_permission');
    const made = await h.request('POST', '/permission-sets', {
      token: boss.token,
      body: { name: 'Displays', permissions: [EXEMPT] },
    });
    expect(made.status).toBe(201);

    const sleeper = await h.signedInOperator();
    await idleFor(sleeper.id, PAST);
    const target = await h.request('GET', `/operators/${sleeper.id}`, { token: boss.token });
    const give = await h.request('PUT', `/operators/${sleeper.id}/assignments`, {
      token: boss.token,
      body: {
        version: target.json?.version,
        assignments: [{ permissionSetId: made.json?.id }],
      },
    });
    expect(give.status).toBe(200);
    expect((await me(sleeper)).status).toBe(401);
    expect(await idleAudits(sleeper.id)).toBe(1);

    const rename = await h.request('PATCH', `/operators/${sleeper.id}`, {
      token: holder.token,
      body: { version: give.json?.version, displayName: 'Changed' },
    });
    expect(rename.json?.code).toBe('owner_required');
  });
});

describe('migration 0011', () => {
  it('gives existing sessions, revoked ones too, their last refresh as last activity', async () => {
    const sandbox = await Sandbox.create();
    try {
      const all = readMigrations();
      const before = Object.fromEntries(Object.entries(all).filter(([n]) => !n.startsWith('0011')));
      await sandbox.migrate(await sandbox.migrationsDir(before));
      await sandbox.as(sandbox.superUrl(), async (c) => {
        await c.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Old Club')`);
        await c.query(
          `INSERT INTO operators (id, username, display_name, password_hash)
           VALUES (uuidv7(), 'old', 'old', '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaGhhc2hoYXNoaGFzaA')`,
        );
        for (const [hash, revoked] of [
          ['a'.repeat(64), false],
          ['b'.repeat(64), true],
        ] as const) {
          await c.query(
            `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at,
               last_used_at, expires_at, absolute_expires_at)
             SELECT uuidv7(), id, 'manager_web', $1, now() - interval '2 days',
               now() - interval '1 day', now() + interval '5 days', now() + interval '20 days'
             FROM operators`,
            [hash],
          );
          if (revoked) {
            await c.query(
              `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'signed_out'
               WHERE refresh_token_hash = $1`,
              [hash],
            );
          }
        }
      });
      await sandbox.migrate(await sandbox.migrationsDir(all));
      const state = await sandbox.as(sandbox.superUrl(), (c) =>
        rowsOf(
          c,
          `SELECT bool_and(last_activity_at = last_used_at) AS same, count(*)::int AS n,
             (SELECT web_idle_sign_out_minutes FROM organization) AS minutes
           FROM operator_sessions`,
        ),
      );
      expect(state).toEqual([{ same: true, n: 2, minutes: 30 }]);
    } finally {
      await sandbox.destroy();
    }
  });
});

function readMigrations(): Record<string, string> {
  const dir = defaultMigrationsDir();
  return Object.fromEntries(
    readdirSync(dir)
      .filter((name) => name.endsWith('.sql'))
      .map((name) => [name, readFileSync(join(dir, name), 'utf8')]),
  );
}
