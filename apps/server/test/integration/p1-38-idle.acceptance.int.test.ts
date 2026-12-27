import { randomUUID } from 'node:crypto';
import { OWNER_ONLY_PERMISSION_KEYS, PERMISSION_KEYS } from '@club/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadContractOperations } from '../../src/auth/permissions/contract-operations.js';
import { PERMISSION_SET_PRESETS } from '../../src/setup/presets.js';
import { addressOf } from '../helpers.js';
import { SocketClient } from '../socket-client.js';
import { ApiHarness, PASSWORD, type ApiReply, type SignedIn } from './api-harness.js';

/**
 * P1-38 "Web idle sign-out": acceptance tests, written from the acceptance criteria of docs/PLAN.md
 * and docs/adr/0021-web-idle-sign-out.md. Nothing waits for minutes: the stored last activity is
 * moved into the past, because the idle rule reads the database clock.
 */

const ORIGIN = 'https://manager.example.com';
const EXEMPT = 'operators.idle_signout_exempt';
const LIMIT = 30 * 60;
/** Last activity this long ago or longer: idle-expired at the default limit. */
const EXPIRED = LIMIT + 60;
const CAP = 3;

let h: ApiHarness;

beforeAll(async () => {
  h = await ApiHarness.start({
    authEnv: { AUTH_ALLOWED_ORIGINS: ORIGIN, AUTH_MAX_SESSIONS_PER_OPERATOR: String(CAP) },
  });
  await h.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Idle Club')`);
});

afterAll(async () => {
  await h?.close();
});

beforeEach(async () => {
  await h.query('UPDATE organization SET web_idle_sign_out_minutes = 30');
});

// -------------------------------------------------------------------------------- helpers

const idleFor = (operatorId: string, seconds: number) =>
  h.query(
    `UPDATE operator_sessions SET last_activity_at = now() - make_interval(secs => $2)
     WHERE operator_id = $1`,
    [operatorId, seconds],
  );

interface SessionRow {
  readonly id: string;
  readonly last_activity_at: Date;
  readonly revoked_reason: string | null;
  readonly refresh_token_hash: string;
  readonly app: string;
}

const sessionsOf = async (operatorId: string) =>
  (await h.query(`SELECT * FROM operator_sessions WHERE operator_id = $1 ORDER BY created_at, id`, [
    operatorId,
  ])) as unknown as SessionRow[];

const onlySession = async (operatorId: string) => {
  const rows = await sessionsOf(operatorId);
  expect(rows).toHaveLength(1);
  return rows[0] as SessionRow;
};

/** The audit entries of the operator's sessions that say "ended for being idle". */
const idleAudits = (operatorId: string) =>
  h.query(
    `SELECT a.actor_type, a.actor_id, a.action, a.reason, a.entity_id FROM audit_log a
     JOIN operator_sessions s ON s.id = a.entity_id
     WHERE s.operator_id = $1 AND a.reason = 'idle_timeout'`,
    [operatorId],
  );

const auditCount = async () =>
  (await h.query('SELECT count(*)::int AS n FROM audit_log'))[0]?.n as number;

const me = (as: SignedIn) => h.request('GET', '/auth/me', { token: as.token });
const signal = (as: SignedIn) => h.request('POST', '/auth/activity', { token: as.token });
const read = (as: SignedIn) => h.request('GET', '/auth/activity', { token: as.token });

async function ownerAccount(extra: readonly string[] = []): Promise<SignedIn> {
  const operator = await h.createOperator(
    extra.length === 0 ? {} : { assignments: [{ permissions: extra as never }] },
  );
  await h.query(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
     SELECT uuidv7(), $1, id, NULL FROM permission_sets WHERE system_key = 'owner'`,
    [operator.id],
  );
  return h.signIn(operator);
}

/** A manager with every key except the owner-only ones, through an ordinary set. */
const NON_OWNER_KEYS = PERMISSION_KEYS.filter(
  (k) => !(OWNER_ONLY_PERMISSION_KEYS as readonly string[]).includes(k),
);
const everythingButOwner = () =>
  h.signedInOperator({ assignments: [{ permissions: NON_OWNER_KEYS }] });
const exemptAccount = (more: readonly string[] = []) =>
  h.signedInOperator({ assignments: [{ permissions: [EXEMPT, ...more] as never }] });

async function webLogin(username: string) {
  const reply = await h.request('POST', '/auth/login', {
    body: { username, password: PASSWORD },
  });
  expect(reply.status, reply.text).toBe(200);
  const header = reply.headers.getSetCookie()[0] as string;
  return {
    reply,
    header,
    cookie: header.split(';')[0] as string,
    token: reply.json?.accessToken as string,
  };
}

const refresh = (cookie: string) =>
  h.request('POST', '/auth/refresh', {
    headers: { cookie, origin: ORIGIN, 'x-requested-with': 'club-web' },
  });

/** The fields of an API body that these tests read. */
interface Body {
  readonly version: number;
  readonly assignments: { readonly permissionSetId: string }[];
  readonly permissions: string[];
  readonly callerAccess: Record<string, unknown>;
  readonly systemKey?: string;
}

const operatorOf = async (as: SignedIn, id: string) =>
  (await h.request('GET', `/operators/${id}`, { token: as.token })).json as unknown as Body;
const setOf = async (as: SignedIn, id: string) =>
  (await h.request('GET', `/permission-sets/${id}`, { token: as.token })).json as unknown as Body;
const organizationOf = async (as: SignedIn) =>
  (await h.request('GET', '/organization', { token: as.token })).json as unknown as Body &
    Record<string, unknown>;

async function patchOrganization(as: SignedIn, body: Record<string, unknown>) {
  const current = await organizationOf(as);
  return h.request('PATCH', '/organization', {
    token: as.token,
    body: { version: current.version, ...body },
  });
}

async function assign(as: SignedIn, targetId: string, assignments: Record<string, unknown>[]) {
  const target = await operatorOf(as, targetId);
  return h.request('PUT', `/operators/${targetId}/assignments`, {
    token: as.token,
    body: { version: target.version, assignments },
  });
}

const createSet = (as: SignedIn, permissions: string[], name = `set ${randomUUID()}`) =>
  h.request('POST', '/permission-sets', { token: as.token, body: { name, permissions } });

const code = (reply: ApiReply) => [reply.status, reply.json?.code];

// -------------------------------------------------------------------------------- activity

describe('what counts as activity', () => {
  it('signing in sets the last activity to now', async () => {
    const as = await h.signedInOperator();
    const [row] = await h.query(
      `SELECT extract(epoch FROM now() - last_activity_at)::int AS age FROM operator_sessions
       WHERE operator_id = $1`,
      [as.id],
    );
    expect(row?.age as number).toBeLessThan(10);
  });

  it('only POST /auth/activity moves it: requests, reads and a refresh (also on grace) do not', async () => {
    const operator = await h.createOperator();
    const login = await webLogin(operator.username);
    const as = { ...operator, token: login.token };
    await idleFor(as.id, 1000);
    const before = (await onlySession(as.id)).last_activity_at.getTime();

    expect((await me(as)).status).toBe(200);
    expect((await read(as)).status).toBe(200);
    expect((await h.request('GET', '/auth/sessions', { token: as.token })).status).toBe(200);
    const first = await refresh(login.cookie);
    expect(first.status, first.text).toBe(200);
    // The same, retired token again: the grace path of a lost response.
    const again = await refresh(login.cookie);
    expect(again.status, again.text).toBe(200);
    expect((await onlySession(as.id)).last_activity_at.getTime()).toBe(before);

    expect((await signal(as)).status).toBe(200);
    expect((await onlySession(as.id)).last_activity_at.getTime()).toBeGreaterThan(before + 900_000);
  });

  it('a password change does not move it', async () => {
    const as = await h.signedInOperator({ mustChangePassword: true });
    await idleFor(as.id, 1000);
    const before = (await onlySession(as.id)).last_activity_at.getTime();
    const changed = await h.request('POST', '/auth/change-password', {
      token: as.token,
      body: { currentPassword: PASSWORD, newPassword: 'another long passphrase 42' },
    });
    expect(changed.status, changed.text).toBeLessThan(300);
    const live = (await sessionsOf(as.id)).filter((s) => s.revoked_reason === null);
    expect(live.map((s) => s.last_activity_at.getTime())).toEqual([before]);
  });

  it('the socket authenticate, subscribe and heartbeat do not move it', async () => {
    const as = await ownerAccount();
    const branchId = await h.createBranch();
    await idleFor(as.id, 1000);
    const before = (await onlySession(as.id)).last_activity_at.getTime();
    const socket = await SocketClient.open(addressOf(h.app).port);
    try {
      expect((await socket.authenticate(as.token)).type).toBe('connection.authenticated');
      expect((await socket.subscribe(randomUUID(), [`branch:${branchId}`])).type).toBe(
        'subscription.updated',
      );
      socket.send({ type: 'heartbeat' });
      expect((await socket.next()).type).toBe('connection.heartbeat');
      expect((await onlySession(as.id)).last_activity_at.getTime()).toBe(before);
    } finally {
      socket.socket.terminate();
    }
  });
});

// -------------------------------------------------------------------------------- the limit

describe('the idle limit', () => {
  it('is 30 minutes for a new organization', async () => {
    const boss = await ownerAccount();
    expect(await organizationOf(boss)).toMatchObject({ webIdleSignOutMinutes: 30 });
    expect((await read(boss)).json).toMatchObject({ timeoutSeconds: LIMIT });
  });

  it.each([30, 5, 1440])(
    'with %i minutes: just inside limit + 60 seconds succeeds, at it the session is refused',
    async (minutes) => {
      await h.query('UPDATE organization SET web_idle_sign_out_minutes = $1', [minutes]);
      const as = await h.signedInOperator();
      await idleFor(as.id, minutes * 60 + 57);
      expect((await me(as)).status).toBe(200);
      await idleFor(as.id, minutes * 60 + 60);
      expect(code(await me(as))).toEqual([401, 'unauthenticated']);
    },
  );

  it('every authenticated operation answers 401 with an unexpired access token', async () => {
    const operations = loadContractOperations().filter((o) => o.access.kind !== 'public');
    expect(operations.length).toBeGreaterThan(20);
    const as = await ownerAccount();
    await idleFor(as.id, EXPIRED);
    const wrong: string[] = [];
    for (const op of operations) {
      const path = op.path.replace(/^\/api\/v1/, '').replace(/\{[^}]*\}/g, randomUUID());
      const method = op.method.toUpperCase();
      const reply = await h.request(method, path, {
        token: as.token,
        ...(method === 'GET' || method === 'DELETE' ? {} : { body: {} }),
      });
      if (reply.status !== 401 || reply.json?.code !== 'unauthenticated') {
        wrong.push(`${method} ${path} -> ${reply.status} ${reply.text}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(await idleAudits(as.id)).toHaveLength(1);
  });

  it('a late signal never revives an idle session', async () => {
    const as = await h.signedInOperator();
    await idleFor(as.id, EXPIRED);
    const before = (await onlySession(as.id)).last_activity_at.getTime();
    expect(code(await signal(as))).toEqual([401, 'unauthenticated']);
    expect(code(await signal(as))).toEqual([401, 'unauthenticated']);
    const row = await onlySession(as.id);
    expect(row.last_activity_at.getTime()).toBe(before);
    expect(row.revoked_reason).toBe('idle_timeout');
    expect((await me(as)).status).toBe(401);
  });

  it('a mobile session is never ended for being idle', async () => {
    const operator = await h.createOperator({ assignments: [{ permissions: ['mobile.use'] }] });
    const login = await h.request('POST', '/auth/mobile/login', {
      body: { username: operator.username, password: PASSWORD },
    });
    const mobile = { ...operator, token: login.json?.accessToken as string };
    await idleFor(mobile.id, 400_000);
    expect((await me(mobile)).status).toBe(200);
    const state = await read(mobile);
    expect(state.json).toEqual({ applies: false, timeoutSeconds: LIMIT });
    expect((await signal(mobile)).json).toEqual({ applies: false, timeoutSeconds: LIMIT });
    const rotated = await h.request('POST', '/auth/mobile/refresh', {
      body: { refreshToken: login.json?.refreshToken },
    });
    expect(rotated.status, rotated.text).toBe(200);
  });

  it('the key through a one-branch assignment (which the API refuses) does not exempt', async () => {
    const branchId = await h.createBranch();
    const as = await h.signedInOperator({ assignments: [{ permissions: [EXEMPT], branchId }] });
    await idleFor(as.id, EXPIRED);
    expect(code(await me(as))).toEqual([401, 'unauthenticated']);
  });

  it('an account that holds the key through any all-branches set is exempt, and still moves its time by signalling', async () => {
    const as = await exemptAccount();
    await idleFor(as.id, 400_000);
    expect((await me(as)).status).toBe(200);
    expect((await read(as)).json).toEqual({ applies: false, timeoutSeconds: LIMIT });
    const before = (await onlySession(as.id)).last_activity_at.getTime();
    expect((await signal(as)).json).toEqual({ applies: false, timeoutSeconds: LIMIT });
    expect((await onlySession(as.id)).last_activity_at.getTime()).toBeGreaterThan(before);
  });
});

// -------------------------------------------------------------------------------- refresh and cookie

describe('refresh and the web cookie', () => {
  it('login and refresh cookies have no Max-Age and no Expires, and keep their other attributes', async () => {
    const operator = await h.createOperator();
    const login = await webLogin(operator.username);
    const refreshed = await refresh(login.cookie);
    expect(refreshed.status, refreshed.text).toBe(200);
    for (const header of [login.header, refreshed.headers.getSetCookie()[0] as string]) {
      expect(header).not.toMatch(/max-age|expires/i);
      expect(header).toContain('HttpOnly');
      expect(header).toContain('Secure');
      expect(header).toContain('SameSite=Strict');
      expect(header).toContain('Path=');
    }
  });

  it('refuses an idle session, clears the cookie, rotates nothing, reports no reuse', async () => {
    const operator = await h.createOperator();
    const login = await webLogin(operator.username);
    await idleFor(operator.id, EXPIRED);
    const before = (await onlySession(operator.id)).refresh_token_hash;
    const reply = await refresh(login.cookie);
    expect(code(reply)).toEqual([401, 'refresh_token_invalid']);
    expect(reply.headers.getSetCookie()[0]).toContain('Max-Age=0');
    const row = await onlySession(operator.id);
    expect(row.refresh_token_hash).toBe(before);
    expect(row.revoked_reason).toBe('idle_timeout');
    expect(await idleAudits(operator.id)).toHaveLength(1);
  });

  it('a retired token of an idle session (grace path) is an ordinary 401, not reuse', async () => {
    const operator = await h.createOperator();
    const login = await webLogin(operator.username);
    expect((await refresh(login.cookie)).status).toBe(200);
    await idleFor(operator.id, EXPIRED);
    const before = (await onlySession(operator.id)).refresh_token_hash;
    const reply = await refresh(login.cookie);
    expect(code(reply)).toEqual([401, 'refresh_token_invalid']);
    const row = await onlySession(operator.id);
    expect(row.refresh_token_hash).toBe(before);
    expect(row.revoked_reason).toBe('idle_timeout');
    const reuse = await h.query(
      `SELECT action, reason FROM audit_log WHERE entity_id = $1 AND (action ILIKE '%reuse%' OR reason ILIKE '%reuse%')`,
      [row.id],
    );
    expect(reuse).toEqual([]);
  });
});

// -------------------------------------------------------------------------------- ending and audit

describe('ending an idle session', () => {
  it('is one audit entry by the system, also when many requests notice it at once', async () => {
    const operator = await h.createOperator();
    const login = await webLogin(operator.username);
    const as = { ...operator, token: login.token };
    await idleFor(as.id, EXPIRED);
    const replies = await Promise.all([
      ...Array.from({ length: 8 }, () => me(as)),
      ...Array.from({ length: 4 }, () => signal(as)),
      refresh(login.cookie),
      refresh(login.cookie),
    ]);
    expect(replies.every((r) => r.status === 401)).toBe(true);
    const session = await onlySession(as.id);
    expect(await idleAudits(as.id)).toEqual([
      {
        actor_type: 'system',
        actor_id: null,
        action: 'operator_session.revoked',
        reason: 'idle_timeout',
        entity_id: session.id,
      },
    ]);
  });

  it('writes the ending and its audit entry together, or neither, and refuses the request anyway', async () => {
    const as = await h.signedInOperator();
    await h.query(`CREATE FUNCTION it_fail_idle_audit() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN IF NEW.reason = 'idle_timeout' THEN RAISE EXCEPTION 'no audit'; END IF; RETURN NEW; END $$`);
    await h.query(`CREATE TRIGGER it_fail_idle_audit BEFORE INSERT ON audit_log
      FOR EACH ROW EXECUTE FUNCTION it_fail_idle_audit()`);
    try {
      await idleFor(as.id, EXPIRED);
      expect((await me(as)).status).toBe(401);
      expect((await onlySession(as.id)).revoked_reason).toBeNull();
    } finally {
      await h.query('DROP TRIGGER it_fail_idle_audit ON audit_log');
      await h.query('DROP FUNCTION it_fail_idle_audit()');
    }
    expect((await me(as)).status).toBe(401);
    expect((await onlySession(as.id)).revoked_reason).toBe('idle_timeout');
    expect(await idleAudits(as.id)).toHaveLength(1);
  });

  it('a signal racing the ending either keeps the session live or is refused, never both', async () => {
    const outcomes: { kept: boolean; revoked: boolean; audits: number }[] = [];
    for (let round = 0; round < 12; round += 1) {
      const as = await h.signedInOperator();
      // Just short of the limit: the requests below straddle the moment it is reached.
      await h.query(
        `UPDATE operator_sessions SET last_activity_at = now() - make_interval(secs => $2)
         WHERE operator_id = $1`,
        [as.id, EXPIRED - 0.004 * round],
      );
      const replies = await Promise.all([signal(as), me(as), signal(as), me(as), signal(as)]);
      const signals = [replies[0], replies[2], replies[4]] as ApiReply[];
      outcomes.push({
        kept: signals.some((r) => r.status === 200),
        revoked: (await onlySession(as.id)).revoked_reason !== null,
        audits: (await idleAudits(as.id)).length,
      });
    }
    for (const o of outcomes) {
      expect(o.kept && o.revoked, JSON.stringify(outcomes)).toBe(false);
      expect(o.audits).toBe(o.revoked ? 1 : 0);
    }
  });

  it('is in neither session list and revoking it is 404', async () => {
    const boss = await ownerAccount();
    const operator = await h.createOperator();
    await h.signIn(operator);
    await idleFor(operator.id, EXPIRED);
    const stale = await onlySession(operator.id);
    const listed = await h.request('GET', `/operators/${operator.id}/sessions`, {
      token: boss.token,
    });
    expect(listed.status, listed.text).toBe(200);
    expect(listed.text).not.toContain(stale.id);

    const second = await h.signIn(operator);
    await h.query(
      `UPDATE operator_sessions SET last_activity_at = now() - make_interval(secs => $2) WHERE id = $1`,
      [stale.id, EXPIRED],
    );
    const own = await h.request('GET', '/auth/sessions', { token: second.token });
    expect(own.text).not.toContain(stale.id);
    expect((own.json?.items as unknown[]).length).toBe(1);
    const revoke = await h.request('DELETE', `/auth/sessions/${stale.id}`, {
      token: second.token,
    });
    expect(revoke.status).toBe(404);
  });

  it('does not count towards the cap of live sessions at sign-in', async () => {
    const operator = await h.createOperator();
    const sessions: SignedIn[] = [];
    for (let i = 0; i < CAP; i += 1) sessions.push(await h.signIn(operator));
    const rows = await sessionsOf(operator.id);
    // The oldest stays in use; every newer one is idle. Without ending the idle ones first,
    // the next sign-in would push out the oldest, which is the only live one.
    for (const row of rows.slice(1)) {
      await h.query(
        `UPDATE operator_sessions SET last_activity_at = now() - make_interval(secs => $2) WHERE id = $1`,
        [row.id, EXPIRED],
      );
    }
    await h.signIn(operator);
    expect((await me(sessions[0] as SignedIn)).status).toBe(200);
    const after = await sessionsOf(operator.id);
    expect(after.filter((r) => r.revoked_reason === null)).toHaveLength(2);
    expect(after.filter((r) => r.revoked_reason === 'idle_timeout')).toHaveLength(CAP - 1);
    expect(await idleAudits(operator.id)).toHaveLength(CAP - 1);
  });
});

// -------------------------------------------------------------------------------- activity endpoints

describe('GET and POST /auth/activity', () => {
  it('answer 401 without a token and for a signed-out session', async () => {
    for (const method of ['GET', 'POST']) {
      expect((await h.request(method, '/auth/activity')).status).toBe(401);
    }
    const as = await h.signedInOperator();
    await h.query(
      `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'signed_out' WHERE operator_id = $1`,
      [as.id],
    );
    expect((await read(as)).status).toBe(401);
    expect((await signal(as)).status).toBe(401);
  });

  it('are allowed while a password change is due', async () => {
    const as = await h.signedInOperator({ mustChangePassword: true });
    expect((await read(as)).status).toBe(200);
    expect((await signal(as)).status).toBe(200);
  });

  it('answer limit + 60 after a signal, write no audit entry, and a repeat is harmless', async () => {
    const as = await h.signedInOperator();
    await idleFor(as.id, 500);
    const before = await auditCount();
    const expected = { applies: true, timeoutSeconds: LIMIT, remainingSeconds: LIMIT + 60 };
    const first = await signal(as);
    expect(first.json).toEqual(expected);
    const second = await signal(as);
    expect(second.json).toEqual(expected);
    const state = (await read(as)).json as { remainingSeconds: number };
    expect(state.remainingSeconds).toBeGreaterThanOrEqual(LIMIT + 58);
    expect(state.remainingSeconds).toBeLessThanOrEqual(LIMIT + 60);
    expect(Number.isInteger(state.remainingSeconds)).toBe(true);
    expect(await auditCount()).toBe(before);
  });

  it('GET changes nothing', async () => {
    const as = await h.signedInOperator();
    await idleFor(as.id, 700);
    const before = (await onlySession(as.id)).last_activity_at.getTime();
    for (let i = 0; i < 3; i += 1) expect((await read(as)).status).toBe(200);
    expect((await onlySession(as.id)).last_activity_at.getTime()).toBe(before);
  });
});

// -------------------------------------------------------------------------------- socket

describe('the manager socket', () => {
  it('ends an idle session within one sweep: the event, close 4401, one audit entry', async () => {
    const as = await h.signedInOperator();
    const socket = await SocketClient.open(addressOf(h.app).port);
    expect((await socket.authenticate(as.token)).type).toBe('connection.authenticated');
    await idleFor(as.id, EXPIRED);
    const started = Date.now();
    expect(await socket.next(8_000)).toMatchObject({
      type: 'operator_session.revoked',
      data: { reason: 'idle_timeout' },
    });
    expect(await socket.closed).toBe(4401);
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(await idleAudits(as.id)).toHaveLength(1);
  });

  it('cannot authenticate with an idle session', async () => {
    const as = await h.signedInOperator();
    await idleFor(as.id, EXPIRED);
    const socket = await SocketClient.open(addressOf(h.app).port);
    socket.send({ type: 'authenticate', accessToken: as.token });
    expect(await socket.closed).toBe(4401);
    expect(socket.messages.map((m) => m.type)).not.toContain('connection.authenticated');
  });

  it('cannot subscribe with an idle session', async () => {
    const as = await ownerAccount();
    const branchId = await h.createBranch();
    const socket = await SocketClient.open(addressOf(h.app).port);
    expect((await socket.authenticate(as.token)).type).toBe('connection.authenticated');
    await idleFor(as.id, EXPIRED);
    socket.send({ type: 'subscribe', requestId: randomUUID(), topics: [`branch:${branchId}`] });
    expect(await socket.closed).toBe(4401);
    expect(socket.messages.map((m) => m.type)).not.toContain('subscription.updated');
    expect(await idleAudits(as.id)).toHaveLength(1);
  });

  it('keeps the socket of an exempt account', async () => {
    const as = await exemptAccount();
    const socket = await SocketClient.open(addressOf(h.app).port);
    try {
      expect((await socket.authenticate(as.token)).type).toBe('connection.authenticated');
      await idleFor(as.id, 400_000);
      await new Promise((resolve) => setTimeout(resolve, 4_500));
      socket.send({ type: 'heartbeat' });
      expect((await socket.next()).type).toBe('connection.heartbeat');
    } finally {
      socket.socket.terminate();
    }
  });
});

// -------------------------------------------------------------------------------- the setting

describe('PATCH /organization webIdleSignOutMinutes', () => {
  it('an Owner sets 5 and 1440, and the old and new value are audited', async () => {
    const boss = await ownerAccount();
    expect((await patchOrganization(boss, { webIdleSignOutMinutes: 5 })).json).toMatchObject({
      webIdleSignOutMinutes: 5,
    });
    expect((await patchOrganization(boss, { webIdleSignOutMinutes: 1440 })).json).toMatchObject({
      webIdleSignOutMinutes: 1440,
    });
    // The harness's audit clock stands still, so the two entries are not ordered by time.
    const entries = await h.query(
      `SELECT changes FROM audit_log WHERE action = 'organization.updated' AND actor_id = $1`,
      [boss.id],
    );
    const limits = entries.map((e) => (e.changes as Record<string, unknown>).webIdleSignOutMinutes);
    expect(limits).toHaveLength(2);
    expect(limits).toContainEqual({ old: 30, new: 5 });
    expect(limits).toContainEqual({ old: 5, new: 1440 });
  });

  it.each([4, 1441, 0, -30, 30.5, '30', null])('refuses %j with 400', async (value) => {
    const boss = await ownerAccount();
    const reply = await patchOrganization(boss, { webIdleSignOutMinutes: value });
    expect(reply.status, reply.text).toBe(400);
    expect(await organizationOf(boss)).toMatchObject({ webIdleSignOutMinutes: 30 });
  });

  it('a non-owner with organization.manage is refused, also with the same value, and nothing changes', async () => {
    const manager = await everythingButOwner();
    const before = await organizationOf(manager);
    for (const value of [30, 60]) {
      const reply = await patchOrganization(manager, {
        name: 'Renamed Along',
        webIdleSignOutMinutes: value,
      });
      expect(code(reply)).toEqual([403, 'owner_required']);
    }
    expect(await organizationOf(manager)).toEqual(before);
    // Without the field the same person may still change the organization.
    expect((await patchOrganization(manager, { name: 'Idle Club' })).status).toBe(200);
  });

  it('without organization.manage it is 403 forbidden', async () => {
    const boss = await ownerAccount();
    const viewer = await h.signedInOperator({
      assignments: [{ permissions: ['organization.view'] }],
    });
    const { version } = await organizationOf(boss);
    const reply = await h.request('PATCH', '/organization', {
      token: viewer.token,
      body: { version, webIdleSignOutMinutes: 60 },
    });
    expect(code(reply)).toEqual([403, 'forbidden']);
    expect(await organizationOf(boss)).toMatchObject({ webIdleSignOutMinutes: 30 });
  });

  it('a stale version is 409', async () => {
    const boss = await ownerAccount();
    const { version } = await organizationOf(boss);
    const send = (minutes: number) =>
      h.request('PATCH', '/organization', {
        token: boss.token,
        body: { version, webIdleSignOutMinutes: minutes },
      });
    expect((await send(60)).status).toBe(200);
    expect(code(await send(90))).toEqual([409, 'stale_version']);
    expect(await organizationOf(boss)).toMatchObject({ webIdleSignOutMinutes: 60 });
  });

  it('callerAccess.changeWebIdleSignOut is true only for an Owner', async () => {
    const boss = await ownerAccount();
    const manager = await everythingButOwner();
    expect((await organizationOf(boss)).callerAccess.changeWebIdleSignOut).toBe(true);
    expect((await organizationOf(manager)).callerAccess.changeWebIdleSignOut).toBe(false);
  });
});

// -------------------------------------------------------------------------------- changes to live sessions

describe('changing the rules under live sessions', () => {
  it('lowering the limit ends a session idle longer than the new one and leaves an active one', async () => {
    const boss = await ownerAccount();
    const quiet = await h.signedInOperator();
    const busy = await h.signedInOperator();
    await idleFor(quiet.id, 10 * 60);
    await idleFor(busy.id, 30);
    expect((await patchOrganization(boss, { webIdleSignOutMinutes: 5 })).status).toBe(200);
    expect(code(await me(quiet))).toEqual([401, 'unauthenticated']);
    expect((await me(busy)).status).toBe(200);
    expect(await idleAudits(quiet.id)).toHaveLength(1);
  });

  it('raising the limit does not revive a session that was already idle-expired', async () => {
    const boss = await ownerAccount();
    const gone = await h.signedInOperator();
    const inside = await h.signedInOperator();
    await idleFor(gone.id, EXPIRED);
    await idleFor(inside.id, 20 * 60);
    expect((await patchOrganization(boss, { webIdleSignOutMinutes: 120 })).status).toBe(200);
    expect((await me(gone)).status).toBe(401);
    expect((await me(inside)).status).toBe(200);
    expect(await idleAudits(gone.id)).toHaveLength(1);
  });

  /**
   * Replacing assignments raises auth_version (P1-17), so the old access token is refused whatever
   * the idle rule says. The session itself is what is judged: its row, and a refresh with its cookie.
   */
  async function webAccount(permissions: readonly string[]) {
    const operator = await h.createOperator({
      assignments: [{ permissions: permissions as never }],
    });
    const login = await webLogin(operator.username);
    return { ...operator, token: login.token, cookie: login.cookie };
  }

  async function expectEndedForIdleness(target: { id: string; cookie: string }) {
    expect(code(await refresh(target.cookie))).toEqual([401, 'refresh_token_invalid']);
    expect((await onlySession(target.id)).revoked_reason).toBe('idle_timeout');
    expect(await idleAudits(target.id)).toHaveLength(1);
  }

  async function expectStillLive(target: { id: string; cookie: string }) {
    const reply = await refresh(target.cookie);
    expect(reply.status, reply.text).toBe(200);
    expect((await onlySession(target.id)).revoked_reason).toBeNull();
    return reply.json?.accessToken as string;
  }

  it('removing the exemption by assignments ends an idle session and leaves an active one', async () => {
    const boss = await ownerAccount();
    const quiet = await webAccount([EXEMPT]);
    const busy = await webAccount([EXEMPT]);
    await idleFor(quiet.id, EXPIRED);
    for (const target of [quiet, busy]) {
      const reply = await assign(boss, target.id, []);
      expect(reply.status, reply.text).toBe(200);
    }
    await expectEndedForIdleness(quiet);
    const token = await expectStillLive(busy);
    expect((await read({ ...busy, token })).json).toMatchObject({ applies: true });
  });

  it('removing the key from a set ends an idle holder and leaves an active one', async () => {
    const boss = await ownerAccount();
    const made = await createSet(boss, [EXEMPT, 'hosts.view']);
    const setId = made.json?.id as string;
    const quiet = await webAccount([]);
    const busy = await webAccount([]);
    for (const target of [quiet, busy]) {
      expect((await assign(boss, target.id, [{ permissionSetId: setId }])).status).toBe(200);
    }
    await idleFor(quiet.id, EXPIRED);
    const { version } = await setOf(boss, setId);
    const reply = await h.request('PATCH', `/permission-sets/${setId}`, {
      token: boss.token,
      body: { version, permissions: ['hosts.view'] },
    });
    expect(reply.status, reply.text).toBe(200);
    await expectEndedForIdleness(quiet);
    await expectStillLive(busy);
  });

  it('adding the key to a set does not revive an idle holder of it', async () => {
    const boss = await ownerAccount();
    const gone = await webAccount(['hosts.view']);
    const setId = (await operatorOf(boss, gone.id)).assignments[0]?.permissionSetId as string;
    await idleFor(gone.id, EXPIRED);
    const { version } = await setOf(boss, setId);
    const reply = await h.request('PATCH', `/permission-sets/${setId}`, {
      token: boss.token,
      body: { version, permissions: ['hosts.view', EXEMPT] },
    });
    expect(reply.status, reply.text).toBe(200);
    await expectEndedForIdleness(gone);
  });

  it('giving the exemption by assignments does not revive an idle session', async () => {
    const boss = await ownerAccount();
    const made = await createSet(boss, [EXEMPT]);
    expect(made.status, made.text).toBe(201);
    const gone = await webAccount([]);
    await idleFor(gone.id, EXPIRED);
    expect((await assign(boss, gone.id, [{ permissionSetId: made.json?.id }])).status).toBe(200);
    await expectEndedForIdleness(gone);
  });
});

// -------------------------------------------------------------------------------- the Owner set

describe('the Owner set leaves out the owner-only keys', () => {
  it('in /auth/me, in the set itself and in callerAccess; an Owner alone is signed out when idle', async () => {
    const boss = await ownerAccount();
    const mine = await h.request('GET', '/auth/me', { token: boss.token });
    expect(mine.text).not.toContain(EXEMPT);
    expect(mine.text).toContain('operators.manage');
    const sets = await h.request('GET', '/permission-sets', { token: boss.token });
    const owner = (sets.json?.items as (Body & Record<string, unknown>)[]).find(
      (s) => s.systemKey === 'owner',
    );
    expect([...(owner?.permissions as string[])].sort()).toEqual([...NON_OWNER_KEYS].sort());
    await idleFor(boss.id, EXPIRED);
    expect((await me(boss)).status).toBe(401);
  });

  it('an Owner who also holds a set with the key is exempt', async () => {
    const boss = await ownerAccount([EXEMPT]);
    await idleFor(boss.id, 400_000);
    expect((await me(boss)).status).toBe(200);
    expect((await read(boss)).json).toMatchObject({ applies: false });
  });
});

describe('only an Owner gives or takes away the exemption', () => {
  it('an Owner without the key creates, assigns, renames, edits, unassigns and deletes such a set', async () => {
    const boss = await ownerAccount();
    const made = await createSet(boss, [EXEMPT]);
    expect(made.status, made.text).toBe(201);
    const setId = made.json?.id as string;
    const target = await h.createOperator();
    const given = await assign(boss, target.id, [{ permissionSetId: setId }]);
    expect(given.status, given.text).toBe(200);
    const patch = async (body: Record<string, unknown>) =>
      h.request('PATCH', `/permission-sets/${setId}`, {
        token: boss.token,
        body: { version: (await setOf(boss, setId)).version, ...body },
      });
    expect((await patch({ name: `renamed ${randomUUID()}` })).status).toBe(200);
    expect((await patch({ permissions: [EXEMPT, 'hosts.view'] })).status).toBe(200);
    expect((await patch({ permissions: [EXEMPT] })).status).toBe(200);
    expect((await assign(boss, target.id, [])).status).toBe(200);
    const { version } = await setOf(boss, setId);
    const deleted = await h.request('DELETE', `/permission-sets/${setId}?version=${version}`, {
      token: boss.token,
    });
    expect(deleted.status, deleted.text).toBeLessThan(300);
  });

  it.each([
    ['a manager without the key', () => everythingButOwner()],
    ['a manager who holds the key', () => exemptAccount(NON_OWNER_KEYS)],
  ])(
    '%s gets 403 cannot_grant_permission for every way of giving or taking it',
    async (_who, make) => {
      const boss = await ownerAccount();
      const manager = await make();
      expect(code(await createSet(manager, [EXEMPT]))).toEqual([403, 'cannot_grant_permission']);
      const made = await createSet(boss, [EXEMPT]);
      const setId = made.json?.id as string;
      const patch = async (body: Record<string, unknown>, id = setId) =>
        h.request('PATCH', `/permission-sets/${id}`, {
          token: manager.token,
          body: { version: (await setOf(boss, id)).version, ...body },
        });
      expect(code(await patch({ name: `x ${randomUUID()}` }))).toEqual([
        403,
        'cannot_grant_permission',
      ]);
      expect(code(await patch({ permissions: [EXEMPT, 'hosts.view'] }))).toEqual([
        403,
        'cannot_grant_permission',
      ]);
      const plain = await createSet(boss, ['hosts.view']);
      expect(
        code(await patch({ permissions: ['hosts.view', EXEMPT] }, plain.json?.id as string)),
      ).toEqual([403, 'cannot_grant_permission']);
      const { version } = await setOf(boss, setId);
      expect(
        code(
          await h.request('DELETE', `/permission-sets/${setId}?version=${version}`, {
            token: manager.token,
          }),
        ),
      ).toEqual([403, 'cannot_grant_permission']);
      const target = await h.createOperator();
      expect(code(await assign(manager, target.id, [{ permissionSetId: setId }]))).toEqual([
        403,
        'cannot_grant_permission',
      ]);
      expect((await setOf(boss, setId)).permissions).toEqual([EXEMPT]);
      expect((await operatorOf(boss, target.id)).assignments).toEqual([]);
    },
  );

  it('a branch assignment of such a set is 400, also from an Owner', async () => {
    const boss = await ownerAccount();
    const made = await createSet(boss, [EXEMPT]);
    const target = await h.createOperator();
    const branchId = await h.createBranch();
    const reply = await assign(boss, target.id, [{ permissionSetId: made.json?.id, branchId }]);
    expect(reply.status, reply.text).toBe(400);
  });
});

describe('only an Owner manages an exempt account', () => {
  it('rename, reset, disable, enable, revoke sessions and assignments are 403 owner_required for others', async () => {
    const boss = await ownerAccount();
    const manager = await everythingButOwner();
    const exemptManager = await exemptAccount(NON_OWNER_KEYS);
    const target = await exemptAccount();
    for (const who of [manager, exemptManager]) {
      const before = await operatorOf(boss, target.id);
      const { version } = before;
      const call = (method: string, path: string, body?: unknown) =>
        h.request(method, `/operators/${target.id}${path}`, {
          token: who.token,
          ...(body === undefined ? {} : { body }),
        });
      const replies = {
        rename: await call('PATCH', '', { version, displayName: 'Changed' }),
        reset: await call('POST', '/reset-password', {
          version,
          temporaryPassword: 'a temporary passphrase 99',
        }),
        disable: await call('POST', '/disable', { version, reason: 'test' }),
        enable: await call('POST', '/enable', { version, reason: 'test' }),
        revoke: await call('DELETE', '/sessions'),
        assignments: await call('PUT', '/assignments', { version, assignments: [] }),
      };
      for (const [action, reply] of Object.entries(replies)) {
        expect([action, ...code(reply)]).toEqual([action, 403, 'owner_required']);
      }
      expect(await operatorOf(boss, target.id)).toEqual(before);
      expect((await me(target)).status).toBe(200);

      const access = (await operatorOf(who, target.id)).callerAccess;
      const allowed = Object.entries(access).filter(([, value]) => value === true);
      expect(allowed, JSON.stringify(access)).toEqual([]);
    }
    // The Owner may.
    const { version } = await operatorOf(boss, target.id);
    const renamed = await h.request('PATCH', `/operators/${target.id}`, {
      token: boss.token,
      body: { version, displayName: 'By the owner' },
    });
    expect(renamed.status, renamed.text).toBe(200);
  });

  it('removing keys from a set that an exempt account holds needs an Owner', async () => {
    const boss = await ownerAccount();
    const manager = await everythingButOwner();
    const shared = await createSet(boss, ['hosts.view', 'hosts.control']);
    const exemptSet = await createSet(boss, [EXEMPT]);
    const target = await h.createOperator();
    const assigned = await assign(boss, target.id, [
      { permissionSetId: shared.json?.id },
      { permissionSetId: exemptSet.json?.id },
    ]);
    expect(assigned.status, assigned.text).toBe(200);
    const patch = async (who: SignedIn) =>
      h.request('PATCH', `/permission-sets/${shared.json?.id as string}`, {
        token: who.token,
        body: {
          version: (await setOf(boss, shared.json?.id as string)).version,
          permissions: ['hosts.view'],
        },
      });
    const refused = await patch(manager);
    expect(refused.status, refused.text).toBe(403);
    expect((await setOf(boss, shared.json?.id as string)).permissions).toHaveLength(2);
    expect((await patch(boss)).status).toBe(200);
  });

  it('an exempt account that is not an Owner can still rename itself and end its own sessions', async () => {
    const target = await exemptAccount(['operators.view', 'operators.manage']);
    const { version } = await operatorOf(target, target.id);
    const renamed = await h.request('PATCH', `/operators/${target.id}`, {
      token: target.token,
      body: { version, displayName: 'My new name' },
    });
    expect(renamed.status, renamed.text).toBe(200);
    const other = await h.signIn(target);
    const sessions = await sessionsOf(target.id);
    const reply = await h.request('DELETE', `/auth/sessions/${sessions[0]?.id as string}`, {
      token: other.token,
    });
    expect(reply.status, reply.text).toBeLessThan(300);
  });
});

describe('the catalogue and the demo presets', () => {
  it('GET /permissions marks the key ownerOnly; callerMayGrant is true only for an Owner', async () => {
    const boss = await ownerAccount();
    const manager = await exemptAccount(NON_OWNER_KEYS);
    for (const [who, may] of [
      [boss, true],
      [manager, false],
    ] as const) {
      const reply = await h.request('GET', '/permissions', { token: who.token });
      const items = reply.json?.items as Record<string, unknown>[];
      const exempt = items.find((p) => p.key === EXEMPT);
      expect(exempt).toMatchObject({ ownerOnly: true, callerMayGrant: may });
      expect(items.filter((p) => p.ownerOnly === true).map((p) => p.key)).toEqual([EXEMPT]);
    }
  });

  it('no demo preset contains the key', () => {
    expect(PERMISSION_SET_PRESETS.length).toBeGreaterThan(0);
    for (const preset of PERMISSION_SET_PRESETS) {
      expect(preset.permissions, preset.slug).not.toContain(EXEMPT);
    }
  });
});
