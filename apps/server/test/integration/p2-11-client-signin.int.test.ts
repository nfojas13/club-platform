import { randomUUID } from 'node:crypto';
import { HOST_SOCKET_PATH } from '@club/contracts';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { PasswordHasher } from '../../src/modules/auth/index.js';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

/** P2-11: sign-in of members and guests at a PC. */

const TEMPORARY = 'Vq7#tanglad-ulan';
const CHOSEN = 'kalabaw-sa-bukid-9';

let harness: ApiHarness;
let manager: SignedIn;
let branch: { id: string; key: string };
let macs = 0;
let members = 0;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  harness = await ApiHarness.start();
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  manager = await harness.signedInOperator({
    assignments: [
      {
        permissions: [
          'devices.manage',
          'hosts.view',
          'hosts.manage',
          'customers.view',
          'customers.manage',
        ],
      },
    ],
  });
  const id = await harness.createBranch();
  const reply = await harness.request('POST', `/branches/${id}/setup-codes`, {
    token: manager.token,
  });
  expect(reply.status, reply.text).toBe(201);
  branch = { id, key: (reply.json?.setupCode as string).split(':').pop() as string };
});

afterEach(() => sockets.splice(0).forEach((socket) => socket.terminate()));

afterAll(async () => {
  await harness?.close();
});

type Boot = { bootId: string; token: string };

async function newPc(at = branch) {
  const n = ++macs;
  const mac = `02:00:00:11:${(n >> 8).toString(16).padStart(2, '0')}:${(n & 255).toString(16).padStart(2, '0')}`;
  const body = { setupKey: at.key, macAddress: mac, clientVersion: '1.0.0' };
  const added = await harness.request('POST', '/devices/hello', { body });
  expect(added.status, added.text).toBe(200);
  const boot = async (bootId: string = randomUUID()): Promise<Boot> => {
    const reply = await harness.request('POST', '/devices/token', { body: { ...body, bootId } });
    expect(reply.status, reply.text).toBe(200);
    return { bootId, token: reply.json?.accessToken as string };
  };
  return {
    id: added.json?.deviceId as string,
    stationId: added.json?.stationId as string,
    boot,
  };
}

/** Opens a socket and sends authenticate; it does not wait for the answer. */
async function dial(boot: Boot) {
  const port = new URL(harness.base).port;
  const socket = new WebSocket(`ws://127.0.0.1:${port}${HOST_SOCKET_PATH}`);
  sockets.push(socket);
  const types: string[] = [];
  socket.on('message', (data) =>
    types.push((JSON.parse((data as Buffer).toString('utf8')) as { type: string }).type),
  );
  socket.on('error', () => undefined);
  await new Promise<void>((resolve) => socket.once('open', () => resolve()));
  socket.send(
    JSON.stringify({
      type: 'authenticate',
      accessToken: boot.token,
      bootId: boot.bootId,
      clientVersion: '1.0.0',
    }),
  );
  const ready = () =>
    vi.waitFor(() => expect(types).toContain('host.seat_state'), { timeout: 5_000 });
  return { socket, ready };
}

/** A PC with a token and a live socket. */
async function livePc(at = branch) {
  const pc = await newPc(at);
  const boot = await pc.boot();
  const host = await dial(boot);
  await host.ready();
  return { ...pc, ...boot, socket: host.socket };
}

type Pc = Awaited<ReturnType<typeof livePc>>;

async function createMember() {
  const n = ++members;
  const username = `signin.member${n}`;
  const reply = await harness.request('POST', '/customers', {
    token: manager.token,
    body: {
      username,
      displayName: `Sign Member ${n}`,
      temporaryPassword: TEMPORARY,
      consent: true,
      homeBranchId: branch.id,
    },
  });
  expect(reply.status, reply.text).toBe(201);
  return { id: reply.json?.id as string, username, displayName: `Sign Member ${n}` };
}

const post = (pc: { token: string }, path: string, body?: unknown): Promise<ApiReply> =>
  harness.request('POST', `/client/${path}`, {
    token: pc.token,
    ...(body === undefined ? {} : { body }),
  });
const login = (pc: Pc, username: string, password = CHOSEN) =>
  post(pc, 'login', { username, password });
const change = (pc: Pc, username: string, currentPassword = TEMPORARY, newPassword = CHOSEN) =>
  post(pc, 'change-password', { username, currentPassword, newPassword });
const me = (pc: { token: string }) => harness.request('GET', '/client/me', { token: pc.token });
const guest = (pc: Pc) => post(pc, 'guest');

/** A member whose password is `CHOSEN`, signed out again. */
async function readyMember(pc: Pc) {
  const member = await createMember();
  const reply = await change(pc, member.username);
  expect(reply.status, reply.text).toBe(200);
  const out = await post(pc, 'logout', { sessionId: reply.json?.sessionId });
  expect(out.status, out.text).toBe(204);
  return member;
}

const open = (stationId: string) =>
  harness.query(`SELECT * FROM sessions WHERE station_id = $1 AND status <> 'ended'`, [stationId]);
const events = (sessionId: unknown) =>
  harness.query(
    `SELECT type, end_reason FROM session_events WHERE session_id = $1 ORDER BY occurred_at, id`,
    [sessionId],
  );
const codeOf = (reply: ApiReply) => [reply.status, reply.json?.code];

async function staff(member: { id: string }, action: 'disable' | 'reset-password') {
  const [row] = await harness.query(`SELECT version FROM customers WHERE id = $1`, [member.id]);
  return harness.request('POST', `/customers/${member.id}/${action}`, {
    token: manager.token,
    body: {
      version: row?.version,
      ...(action === 'disable' ? { reason: 'test' } : { temporaryPassword: TEMPORARY }),
    },
  });
}

async function deviceAction(pc: { id: string }, action: string, extra: object = {}) {
  const [row] = await harness.query(`SELECT version FROM devices WHERE id = $1`, [pc.id]);
  return harness.request('POST', `/branches/${branch.id}/devices/${pc.id}/${action}`, {
    token: manager.token,
    body: { version: row?.version, ...extra },
  });
}

/** Until this many statements wait for a lock. */
const waiting = (count: number) =>
  vi.waitFor(
    async () => {
      const [row] = await harness.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      expect(row?.n).toBeGreaterThanOrEqual(count);
    },
    { timeout: 1_500, interval: 10 },
  );

/**
 * Runs `first` and then `second` while a lock holds `first` back, each only once the one before
 * waits in the database, then releases it: they go through in that order.
 */
async function inOrder(
  holdSql: string,
  values: unknown[],
  first: () => Promise<ApiReply>,
  second: () => Promise<ApiReply>,
): Promise<[ApiReply, ApiReply]> {
  const holder = new Client({ connectionString: harness.sandbox.superUrl() });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query(holdSql, values);
    const a = first();
    await waiting(1);
    const b = second();
    await waiting(2);
    await holder.query('COMMIT');
    return [await a, await b];
  } finally {
    await holder.end();
  }
}

const HOLD_DEVICE = `SELECT 1 FROM devices WHERE id = $1 FOR UPDATE`;
const HOLD_MEMBER = `SELECT pg_advisory_xact_lock(hashtextextended('customer:' || $1, 0))`;

describe('member sign-in', () => {
  it('rule-11 answers a wrong name, a wrong password and a disabled member alike', async () => {
    const pc = await livePc();
    const member = await readyMember(pc);
    const disabled = await readyMember(pc);
    expect((await staff(disabled, 'disable')).status).toBe(200);

    const replies = [
      await login(pc, 'nobody.at.all'),
      await login(pc, member.username, 'not the password'),
      await login(pc, disabled.username),
    ];
    const shapes = replies.map(({ status, json }) => ({ status, ...json, requestId: undefined }));
    expect(shapes[0]).toMatchObject({ status: 401, code: 'invalid_credentials' });
    expect(shapes[1]).toEqual(shapes[0]);
    expect(shapes[2]).toEqual(shapes[0]);
    expect(await open(pc.stationId)).toHaveLength(0);
    // Nothing typed is ever logged.
    expect(JSON.stringify(harness.capture)).not.toContain('not the password');
  });

  it('rule-11 refuses the pair of name and PC after five failures, and only that pair', async () => {
    const pc = await livePc();
    const other = await livePc();
    const member = await readyMember(pc);
    for (let i = 0; i < 5; i++) {
      expect((await login(pc, member.username.toUpperCase(), 'wrong-pass')).status).toBe(401);
    }
    const refused = await login(pc, member.username);
    expect(codeOf(refused)).toEqual([429, 'rate_limited']);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    // change-password counts in the same layers.
    expect((await change(pc, member.username, CHOSEN, 'another-long-one-3')).status).toBe(429);
    expect((await login(other, member.username)).status).toBe(200);
  });

  it('rule-11 slows a name down over all PCs above twenty failures', async () => {
    const pcs = [];
    for (let i = 0; i < 6; i++) pcs.push(await livePc());
    const member = await readyMember(pcs[0] as Pc);
    for (let i = 0; i < 21; i++) {
      const reply = await login(pcs[i % 5] as Pc, member.username, 'wrong-pass');
      expect(reply.status, reply.text).toBe(401);
    }
    const refused = await login(pcs[5] as Pc, member.username);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeLessThanOrEqual(30);
    // Never locked: after the spacing one attempt gets through.
    await harness.query(
      `UPDATE login_attempts SET attempted_at = attempted_at - interval '31 seconds'
       WHERE kind = 'customer_login'`,
    );
    expect((await login(pcs[5] as Pc, member.username)).status).toBe(200);
  });

  it('rule-11 keeps member failures apart from an operator of the same name', async () => {
    const pc = await livePc();
    const operator = await harness.createOperator();
    for (let i = 0; i < 6; i++) await login(pc, operator.username, 'wrong-pass');
    await expect(harness.signIn(operator)).resolves.toMatchObject({ id: operator.id });
  });

  it('rule-11 lets a temporary password only choose a new one', async () => {
    const pc = await livePc();
    const member = await createMember();
    expect(codeOf(await login(pc, member.username, TEMPORARY))).toEqual([
      403,
      'password_change_required',
    ]);
    expect(await open(pc.stationId)).toHaveLength(0);
    for (const [password, code] of [
      [TEMPORARY, 'password_unchanged'],
      ['password123', 'password_too_weak'],
      ['short', 'password_too_weak'],
      [member.username, 'password_too_weak'],
    ] as const) {
      const reply = await change(pc, member.username, TEMPORARY, password);
      expect(reply.status, reply.text).toBe(400);
      expect(reply.json?.errors).toEqual([{ pointer: '/newPassword', code }]);
    }
    const done = await change(pc, member.username);
    expect(done.status, done.text).toBe(200);
    expect(done.json).toMatchObject({ customerKind: 'member', displayName: member.displayName });
    expect((await me(pc)).json?.session).toMatchObject({ sessionId: done.json?.sessionId });
    const [row] = await harness.query(`SELECT must_change_password FROM customers WHERE id = $1`, [
      member.id,
    ]);
    expect(row?.must_change_password).toBe(false);
    const audit = await harness.query(
      `SELECT action, actor_type, device_id FROM audit_log WHERE entity_id IN ($1, $2)
       AND actor_type = 'device' ORDER BY action`,
      [member.id, done.json?.sessionId],
    );
    expect(audit.map((a) => a.action)).toEqual(['customer.password_changed', 'session.started']);
    expect(audit[0]).toMatchObject({ actor_type: 'device', device_id: pc.id });
    expect(JSON.stringify(harness.capture)).not.toContain(CHOSEN);
  });

  it('keeps a temporary password when the seat cannot be used', async () => {
    const pc = await livePc();
    const member = await createMember();
    await harness.query(`UPDATE stations SET service_state = 'maintenance' WHERE id = $1`, [
      pc.stationId,
    ]);
    expect(codeOf(await change(pc, member.username))).toEqual([409, 'station_unavailable']);
    const [row] = await harness.query(`SELECT must_change_password FROM customers WHERE id = $1`, [
      member.id,
    ]);
    expect(row?.must_change_password).toBe(true);
  });

  it('refuses a member active elsewhere and replaces a pending session', async () => {
    const [first, second] = [await livePc(), await livePc()];
    const member = await readyMember(first);
    const started = await login(first, member.username);
    expect(started.status).toBe(200);
    expect(codeOf(await login(second, member.username))).toEqual([409, 'member_in_use']);
    expect(codeOf(await login(first, member.username))).toEqual([409, 'station_in_use']);
    expect(codeOf(await guest(first))).toEqual([409, 'station_in_use']);

    await harness.query(
      `UPDATE sessions SET status = 'pending', pending_since = now() WHERE id = $1`,
      [started.json?.sessionId],
    );
    const moved = await login(second, member.username);
    expect(moved.status, moved.text).toBe(200);
    expect(await events(started.json?.sessionId)).toEqual([
      { type: 'started', end_reason: null },
      { type: 'ended', end_reason: 'signed_in_elsewhere' },
    ]);
    expect(await open(first.stationId)).toHaveLength(0);
  });

  it('gives one session per member under 20 simultaneous sign-ins', async () => {
    const pcs: Pc[] = [];
    for (let i = 0; i < 20; i++) pcs.push(await livePc());
    const member = await readyMember(pcs[0] as Pc);
    const replies = await Promise.all(pcs.map((pc) => login(pc, member.username)));
    expect(replies.filter((r) => r.status === 200)).toHaveLength(1);
    for (const reply of replies.filter((r) => r.status !== 200)) {
      expect([409, 429], reply.text).toContain(reply.status);
    }
    const rows = await harness.query(
      `SELECT id FROM sessions WHERE customer_id = $1 AND status <> 'ended'`,
      [member.id],
    );
    expect(rows).toHaveLength(1);
  });

  it('gives one session per seat under 20 simultaneous sign-ins', async () => {
    const pc = await livePc();
    const replies = await Promise.all(Array.from({ length: 20 }, () => guest(pc)));
    expect(replies.filter((r) => r.status === 200)).toHaveLength(1);
    for (const reply of replies.filter((r) => r.status !== 200)) {
      expect([409, 429], reply.text).toContain(reply.status);
    }
    expect(await open(pc.stationId)).toHaveLength(1);
  });
});

describe('guests, seats and sign-out', () => {
  it('creates a guest, and refuses one when the branch turned guests off', async () => {
    const pc = await livePc();
    const reply = await guest(pc);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.json).toMatchObject({ customerKind: 'guest' });
    const [row] = await harness.query(
      `SELECT c.kind, c.home_branch_id, s.boot_id, s.started_by FROM sessions s
       JOIN customers c ON c.id = s.customer_id WHERE s.id = $1`,
      [reply.json?.sessionId],
    );
    expect(row).toEqual({
      kind: 'guest',
      home_branch_id: branch.id,
      boot_id: pc.bootId,
      started_by: 'pc',
    });

    const settings = `/branches/${branch.id}/pc-settings`;
    const set = async (guestSignInEnabled: boolean) => {
      const now = await harness.request('GET', settings, { token: manager.token });
      const done = await harness.request('PATCH', settings, {
        token: manager.token,
        body: { version: now.json?.version, guestSignInEnabled },
      });
      expect(done.status, done.text).toBe(200);
    };
    await set(false);
    const other = await livePc();
    expect(codeOf(await guest(other))).toEqual([409, 'guest_sign_in_off']);
    expect(await open(other.stationId)).toHaveLength(0);
    await set(true);
  });

  it('refuses a seat in maintenance, out of order or retired', async () => {
    const pc = await livePc();
    for (const change of [
      `service_state = 'maintenance'`,
      `service_state = 'out_of_order'`,
      `service_state = 'in_service', retired = true`,
    ]) {
      await harness.query(`UPDATE stations SET ${change} WHERE id = $1`, [pc.stationId]);
      expect(codeOf(await guest(pc))).toEqual([409, 'station_unavailable']);
    }
    expect(await open(pc.stationId)).toHaveLength(0);
  });

  it('ends a session once, only on its own seat', async () => {
    const [pc, other] = [await livePc(), await livePc()];
    const sessionId = (await guest(pc)).json?.sessionId;
    expect((await post(other, 'logout', { sessionId })).status).toBe(204);
    expect(await open(pc.stationId)).toHaveLength(1);
    expect((await post(pc, 'logout', { sessionId, signedOutOffline: true })).status).toBe(204);
    expect((await post(pc, 'logout', { sessionId })).status).toBe(204);
    expect(await events(sessionId)).toEqual([
      { type: 'started', end_reason: null },
      { type: 'ended', end_reason: 'signed_out' },
    ]);
    const audit = await harness.query(
      `SELECT action FROM audit_log WHERE entity_id = $1 ORDER BY action`,
      [sessionId],
    );
    expect(audit.map((a) => a.action)).toEqual(['session.ended', 'session.started']);
  });

  it('answers station_has_pc to retiring a seat with a PC, before and after a sign-in', async () => {
    const retire = async (stationId: string) => {
      const [row] = await harness.query(`SELECT version FROM stations WHERE id = $1`, [stationId]);
      return harness.request(
        'DELETE',
        `/branches/${branch.id}/stations/${stationId}?version=${String(row?.version)}`,
        { token: manager.token },
      );
    };
    const hold = `SELECT 1 FROM stations WHERE id = $1 FOR UPDATE`;
    const first = await livePc();
    const [started, refused] = await inOrder(
      hold,
      [first.stationId],
      () => guest(first),
      () => retire(first.stationId),
    );
    expect(started.status, started.text).toBe(200);
    expect(refused.status, refused.text).toBe(409);
    const second = await livePc();
    const [refusedFirst, startedAfter] = await inOrder(
      hold,
      [second.stationId],
      () => retire(second.stationId),
      () => guest(second),
    );
    expect(refusedFirst.status, refusedFirst.text).toBe(409);
    expect(startedAfter.status, startedAfter.text).toBe(200);
  });
});

const attemptsOfPc = (pc: { id: string }) =>
  harness.query(`SELECT succeeded FROM login_attempts WHERE device_id = $1 ORDER BY id`, [pc.id]);
const hashOf = async (member: { id: string }) =>
  (await harness.query(`SELECT password_hash FROM customers WHERE id = $1`, [member.id]))[0]
    ?.password_hash;

describe('a correct password that cannot sign in', () => {
  it('rule-11 is recorded at a seat in maintenance, out of order or taken', async () => {
    const pc = await livePc();
    const temporary = await createMember();
    const ready = await readyMember(await livePc());
    const before = await hashOf(temporary);
    for (const state of ['maintenance', 'out_of_order', 'in_service']) {
      await harness.query(`UPDATE stations SET service_state = $2 WHERE id = $1`, [
        pc.stationId,
        state,
      ]);
      if (state === 'in_service') expect((await guest(pc)).status).toBe(200);
      const code = state === 'in_service' ? 'station_in_use' : 'station_unavailable';
      expect(codeOf(await login(pc, ready.username))).toEqual([409, code]);
      expect(codeOf(await change(pc, temporary.username))).toEqual([409, code]);
      expect(await hashOf(temporary)).toBe(before);
    }
    expect(await attemptsOfPc(pc)).toEqual(Array.from({ length: 6 }, () => ({ succeeded: true })));
    expect(await open(pc.stationId)).toHaveLength(1);
  });

  it('rule-11 is recorded for a member active elsewhere, whose password stays', async () => {
    const [first, second] = [await livePc(), await livePc()];
    const member = await readyMember(first);
    expect((await login(first, member.username)).status).toBe(200);
    const before = await hashOf(member);
    expect(codeOf(await login(second, member.username))).toEqual([409, 'member_in_use']);
    expect(codeOf(await change(second, member.username, CHOSEN, 'another-long-one-3'))).toEqual([
      409,
      'member_in_use',
    ]);
    expect(await hashOf(member)).toBe(before);
    expect(await attemptsOfPc(second)).toEqual([{ succeeded: true }, { succeeded: true }]);
    expect(await open(first.stationId)).toHaveLength(1);
  });
});

describe('what a right password leaves behind', () => {
  it('rule-11 records it when the socket drops before the locks, and starts nothing', async () => {
    const member = await readyMember(await livePc());
    const pc = await livePc();
    const holder = new Client({ connectionString: harness.sandbox.superUrl() });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(HOLD_DEVICE, [pc.id]);
      const reply = login(pc, member.username);
      await waiting(1);
      pc.socket.close();
      await vi.waitFor(async () => expect((await me(pc)).status).toBe(409));
      await holder.query('COMMIT');
      expect(codeOf(await reply)).toEqual([409, 'station_offline']);
    } finally {
      await holder.end();
    }
    expect(await attemptsOfPc(pc)).toEqual([{ succeeded: true }]);
    expect(await open(pc.stationId)).toHaveLength(0);
  });

  it('rule-11 hashes a new password once, whatever the current one and the policy say', async () => {
    const pc = await livePc();
    const member = await createMember();
    const hashes = vi.spyOn(harness.app.get(PasswordHasher), 'hashMember');
    try {
      for (const [username, current, next, status] of [
        [member.username, 'not-the-password', CHOSEN, 401],
        [member.username, 'not-the-password', 'password123', 401],
        ['nobody.at.all', 'not-the-password', CHOSEN, 401],
        [member.username, TEMPORARY, 'password123', 400],
        [member.username, TEMPORARY, CHOSEN, 200],
      ] as const) {
        hashes.mockClear();
        const reply = await change(pc, username, current, next);
        expect(reply.status, reply.text).toBe(status);
        expect(hashes).toHaveBeenCalledTimes(1);
      }
    } finally {
      hashes.mockRestore();
    }
  });
});

describe('the name limit and change-password', () => {
  /** Twenty-one wrong passwords of the member, then past the spacing. */
  async function overTheLimit() {
    const pcs: Pc[] = [];
    for (let i = 0; i < 7; i++) pcs.push(await livePc());
    const member = await readyMember(pcs[6] as Pc);
    for (let i = 0; i < 21; i++) {
      expect((await login(pcs[i % 5] as Pc, member.username, 'wrong-pass')).status).toBe(401);
    }
    await harness.query(
      `UPDATE login_attempts SET attempted_at = attempted_at - interval '31 seconds'
       WHERE kind = 'customer_login'`,
    );
    return { pcs, member };
  }

  it('rule-11 gives parallel weak-password guesses from several PCs one verdict at most', async () => {
    const { pcs, member } = await overTheLimit();
    const [row] = await harness.query(
      `SELECT identifier_hash FROM login_attempts WHERE device_id = $1 LIMIT 1`,
      [(pcs[0] as Pc).id],
    );
    // A wrong guess is first in line for the name; the others, one of them right, come at once.
    const [first, rest] = await (async () => {
      const holder = new Client({ connectionString: harness.sandbox.superUrl() });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(
          `SELECT pg_advisory_xact_lock(hashtextextended('customer-login:' || $1, 0))`,
          [row?.identifier_hash],
        );
        const guess = (pc: Pc, current: string) =>
          change(pc, member.username, current, 'password123');
        const one = guess(pcs[0] as Pc, 'guess-number-0');
        await waiting(1);
        const others = Promise.all(
          pcs.slice(1).map((pc, i) => guess(pc, i === 2 ? CHOSEN : `guess-number-${i + 1}`)),
        );
        await waiting(2);
        await holder.query('COMMIT');
        return [await one, await others] as const;
      } finally {
        await holder.end();
      }
    })();
    expect(first.status, first.text).toBe(401);
    expect(rest.map((r) => r.status)).toEqual(Array.from({ length: 6 }, () => 429));
  });

  it('rule-11 counts the limit again before it judges the new password', async () => {
    const { pcs, member } = await overTheLimit();
    const [row] = await harness.query(
      `SELECT identifier_hash FROM login_attempts WHERE device_id = $1 LIMIT 1`,
      [(pcs[0] as Pc).id],
    );
    const [wrong, right] = await inOrder(
      `SELECT pg_advisory_xact_lock(hashtextextended('customer-login:' || $1, 0))`,
      [row?.identifier_hash],
      () => change(pcs[5] as Pc, member.username, 'not-the-password', 'password123'),
      () => change(pcs[6] as Pc, member.username, CHOSEN, 'password123'),
    );
    expect(wrong.status, wrong.text).toBe(401);
    expect(right.status, right.text).toBe(429);
    const warnings = JSON.stringify(harness.capture);
    expect(warnings).toContain('member_sign_in_limited');
    expect(warnings).not.toContain(member.username);
  });
});

describe('a branch with sessions', () => {
  async function newBranch() {
    const id = await harness.createBranch();
    const reply = await harness.request('POST', `/branches/${id}/setup-codes`, {
      token: manager.token,
    });
    expect(reply.status, reply.text).toBe(201);
    return { id, key: (reply.json?.setupCode as string).split(':').pop() as string };
  }

  async function archiver() {
    const admin = await harness.signedInOperator({
      assignments: [{ permissions: ['branches.manage'] }],
    });
    return async (id: string) => {
      const [row] = await harness.query(`SELECT version FROM branches WHERE id = $1`, [id]);
      return harness.request('POST', `/branches/${id}/archive`, {
        token: admin.token,
        body: { version: row?.version },
      });
    };
  }

  const statusOf = async (id: string) =>
    (await harness.query(`SELECT status FROM branches WHERE id = $1`, [id]))[0]?.status;

  it('cannot be archived until they have ended', async () => {
    const archive = await archiver();
    const at = await newBranch();
    const pc = await livePc(at);
    const sessionId = (await guest(pc)).json?.sessionId;
    expect(codeOf(await archive(at.id))).toEqual([409, 'branch_in_use']);
    expect((await post(pc, 'logout', { sessionId })).status).toBe(204);
    expect((await archive(at.id)).status).toBe(200);
  });

  it('cannot be archived by an archive that waits for a sign-in', async () => {
    const archive = await archiver();
    const at = await newBranch();
    const pc = await livePc(at);
    const [started, refused] = await inOrder(
      HOLD_DEVICE,
      [pc.id],
      () => guest(pc),
      () => archive(at.id),
    );
    expect(started.status, started.text).toBe(200);
    expect(codeOf(refused)).toEqual([409, 'branch_in_use']);
    expect(await statusOf(at.id)).toBe('active');
  });

  it('starts nothing for a sign-in that waits for an archive', async () => {
    const archive = await archiver();
    const at = await newBranch();
    const pc = await livePc(at);
    const [archived, late] = await inOrder(
      `SELECT 1 FROM branches WHERE id = $1 FOR UPDATE`,
      [at.id],
      () => archive(at.id),
      () => guest(pc),
    );
    expect(archived.status, archived.text).toBe(200);
    expect(codeOf(late)).toEqual([401, 'setup_key_invalid']);
    expect(await open(pc.stationId)).toHaveLength(0);
  });
});

describe('retiring a seat without a PC', () => {
  /** A seat no API path can put a session on: the start is made here, with the locks of one. */
  async function emptySeat() {
    const [row] = await harness.query(
      `INSERT INTO stations (id, branch_id, number, name)
       VALUES (uuidv7(), $1, $2, $3) RETURNING id`,
      [branch.id, 900 + ++members, `Empty ${members}`],
    );
    return row?.id as string;
  }

  async function starter() {
    const member = await createMember();
    const client = new Client({ connectionString: harness.sandbox.superUrl() });
    await client.connect();
    /** True when a session was started: not on a seat that reads as retired under the lock. */
    const start = async (stationId: string) => {
      await client.query('SELECT 1 FROM stations WHERE id = $1 FOR SHARE', [stationId]);
      const res = await client.query(
        `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
         SELECT uuidv7(), branch_id, id, $2, 'pc', uuidv4() FROM stations
         WHERE id = $1 AND NOT retired`,
        [stationId, member.id],
      );
      return res.rowCount === 1;
    };
    return { client, start };
  }

  const retire = async (stationId: string) => {
    const [row] = await harness.query(`SELECT version FROM stations WHERE id = $1`, [stationId]);
    return harness.request(
      'DELETE',
      `/branches/${branch.id}/stations/${stationId}?version=${String(row?.version)}`,
      { token: manager.token },
    );
  };
  it('is refused with station_in_use while a start that came first is committing', async () => {
    const stationId = await emptySeat();
    const { client, start } = await starter();
    try {
      await client.query('BEGIN');
      expect(await start(stationId)).toBe(true);
      const reply = retire(stationId);
      await waiting(1);
      await client.query('COMMIT');
      expect(codeOf(await reply)).toEqual([409, 'station_in_use']);
      expect(await open(stationId)).toHaveLength(1);
    } finally {
      await client.end();
    }
  });

  it('leaves a start that comes during it with a retired seat', async () => {
    const stationId = await emptySeat();
    // A layout row held here stops the retirement after it has locked the seat.
    const [layout] = await harness.query(
      `INSERT INTO layouts (id, branch_id, name) VALUES (uuidv7(), $1, 'Held') RETURNING id`,
      [branch.id],
    );
    await harness.query(
      `INSERT INTO layout_items (layout_id, station_id, branch_id, x, y, rotation)
       VALUES ($1, $2, $3, 0, 0, 0)`,
      [layout?.id, stationId, branch.id],
    );
    const holder = new Client({ connectionString: harness.sandbox.superUrl() });
    await holder.connect();
    const { client, start } = await starter();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM layouts WHERE id = $1 FOR UPDATE', [layout?.id]);
      const reply = retire(stationId);
      await waiting(1);
      await client.query('BEGIN');
      const started = start(stationId);
      await waiting(2);
      await holder.query('COMMIT');
      expect((await reply).status).toBe(204);
      expect(await started).toBe(false);
      await client.query('COMMIT');
      expect(await open(stationId)).toHaveLength(0);
    } finally {
      await holder.end();
      await client.end();
    }
  });
});

describe('the socket and the boot id', () => {
  it('rule-01 serves a PC only while its socket is live with the boot id of the token', async () => {
    const pc = await newPc();
    const boot = await pc.boot();
    const later = await pc.boot();
    const routes = () =>
      Promise.all([
        me(boot),
        post(boot, 'guest'),
        post(boot, 'login', { username: 'somebody', password: 'x' }),
        post(boot, 'logout', { sessionId: randomUUID() }),
        post(boot, 'change-password', {
          username: 'somebody',
          currentPassword: 'x',
          newPassword: 'y',
        }),
      ]);
    for (const reply of await routes()) {
      expect(codeOf(reply)).toEqual([409, 'station_offline']);
    }
    await (await dial(later)).ready();
    for (const reply of await routes()) {
      expect(codeOf(reply)).toEqual([409, 'duplicate_device']);
    }
    const [row] = await harness.query(`SELECT duplicate_seen_at FROM devices WHERE id = $1`, [
      pc.id,
    ]);
    expect(row?.duplicate_seen_at).not.toBeNull();
  });

  it('rule-01 never shows a session of another boot id', async () => {
    const pc = await livePc();
    expect((await guest(pc)).status).toBe(200);
    // As if the session were of an earlier start that nothing has ended yet.
    await harness.query(`UPDATE sessions SET boot_id = uuidv4() WHERE station_id = $1`, [
      pc.stationId,
    ]);
    const reply = await me(pc);
    expect(reply.status).toBe(200);
    expect(reply.json?.session).toBeUndefined();
  });

  it('rule-01 ends the session when a new boot id authenticates after a sign-in', async () => {
    const pc = await livePc();
    const sessionId = (await guest(pc)).json?.sessionId;
    pc.socket.terminate();
    const next = await pc.boot();
    await vi.waitFor(async () => expect((await me(pc)).status).toBe(409));
    await (await dial(next)).ready();
    expect(await open(pc.stationId)).toHaveLength(0);
    expect((await events(sessionId)).at(-1)).toEqual({ type: 'ended', end_reason: 'pc_rebooted' });
    const old = await me(pc);
    expect(codeOf(old)).toEqual([409, 'duplicate_device']);
    expect(old.json?.session).toBeUndefined();
    expect((await me(next)).json?.session).toBeUndefined();
  });

  it('rule-01 starts nothing when a new boot id authenticates while a sign-in waits', async () => {
    const pc = await livePc();
    let dialled: Awaited<ReturnType<typeof dial>> | undefined;
    const [reply] = await inOrder(
      HOLD_DEVICE,
      [pc.id],
      () => guest(pc),
      async () => {
        const closed = new Promise((resolve) => pc.socket.once('close', resolve));
        pc.socket.close();
        await closed;
        await vi.waitFor(async () => expect((await me(pc)).status).toBe(409));
        dialled = await dial(await pc.boot());
        return me(pc);
      },
    );
    await dialled?.ready();
    expect(reply.status, reply.text).toBe(409);
    expect(await open(pc.stationId)).toHaveLength(0);
  });
});

describe('races with staff', () => {
  const actions = [
    ['block', {}],
    ['remove', {}],
  ] as const;

  it.each(actions)('leaves no session on a seat after a %s, in both orders', async (action) => {
    const a = await livePc();
    const [started, done] = await inOrder(
      HOLD_DEVICE,
      [a.id],
      () => guest(a),
      () => deviceAction(a, action),
    );
    expect(started.status, started.text).toBe(200);
    expect(done.status, done.text).toBe(200);
    expect(await open(a.stationId)).toHaveLength(0);

    const b = await livePc();
    const [first, late] = await inOrder(
      HOLD_DEVICE,
      [b.id],
      () => deviceAction(b, action),
      () => guest(b),
    );
    expect(first.status, first.text).toBe(200);
    expect(late.status, late.text).toBeGreaterThanOrEqual(400);
    expect(await open(b.stationId)).toHaveLength(0);
  });

  it('leaves no session on a retired seat after a replace, in both orders', async () => {
    for (const signInFirst of [true, false]) {
      const old = await livePc();
      const fresh = await livePc();
      const replace = () => deviceAction(fresh, 'replace', { stationId: old.stationId });
      const signIn = () => guest(old);
      const [first, second] = await inOrder(
        HOLD_DEVICE,
        [old.id],
        signInFirst ? signIn : replace,
        signInFirst ? replace : signIn,
      );
      const [started, replaced] = signInFirst ? [first, second] : [second, first];
      if (signInFirst) {
        // The sign-in commits first, so the replace finds the seat in use.
        expect(started.status, started.text).toBe(200);
        expect(codeOf(replaced)).toEqual([409, 'station_in_use']);
      } else {
        expect(replaced.status, replaced.text).toBe(200);
        expect(started.status, started.text).toBeGreaterThanOrEqual(400);
        expect(await open(old.stationId)).toHaveLength(0);
      }
      const bad = await harness.query(
        `SELECT s.id FROM sessions s JOIN stations st ON st.id = s.station_id
         JOIN hosts h ON h.station_id = st.id JOIN devices d ON d.id = h.device_id
         WHERE s.status <> 'ended' AND (st.retired OR d.status <> 'active')`,
      );
      expect(bad).toHaveLength(0);
    }
  });

  it.each(['disable', 'reset-password'] as const)(
    'rule-11 a sign-in and a %s at the same moment leave nobody signed in',
    async (action) => {
      const pc = await livePc();
      const member = await readyMember(pc);
      const [started, done] = await inOrder(
        HOLD_MEMBER,
        [member.id],
        () => login(pc, member.username),
        () => staff(member, action),
      );
      expect(started.status, started.text).toBe(200);
      expect(done.status, done.text).toBe(200);
      expect(await open(pc.stationId)).toHaveLength(0);

      const other = await livePc();
      const again = await readyMember(other);
      // The sign-in comes after a waiting writer, and so does not overtake it.
      const [first, late] = await inOrder(
        HOLD_MEMBER,
        [again.id],
        () => staff(again, action),
        () => login(other, again.username),
      );
      expect(first.status, first.text).toBe(200);
      expect(codeOf(late)).toEqual([401, 'invalid_credentials']);
      expect(await open(other.stationId)).toHaveLength(0);
    },
  );

  it('rule-11 never overwrites a reset by staff with a change-password', async () => {
    const pc = await livePc();
    const member = await createMember();
    const [reset, changed] = await inOrder(
      HOLD_MEMBER,
      [member.id],
      () => staff(member, 'reset-password'),
      () => change(pc, member.username),
    );
    expect(reset.status, reset.text).toBe(200);
    expect(codeOf(changed)).toEqual([401, 'invalid_credentials']);
    expect((await login(pc, member.username, TEMPORARY)).status).toBe(403);
    expect(await open(pc.stationId)).toHaveLength(0);
  });
});
