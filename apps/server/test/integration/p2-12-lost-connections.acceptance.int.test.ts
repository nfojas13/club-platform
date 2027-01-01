// Acceptance tests of P2-12 (lost connections, resume, reboot and server restart), written from the
// criteria and notes in docs/PLAN.md, spec rules 1 and 11, the contract and ADR 0024, not from the
// builder's code. Every password here is made up.
//
// No test waits for minutes. The job's monotonic clock is moved by hand, one `runOnce` per step of at
// most 15 s (a larger jump is a server restart), and a PC's silence is written into
// `devices.last_seen_at`. Real sockets on 127.0.0.1; every frame a PC gets is checked against the
// contract.
//
// Not covered: a staff sign-out of a pending session. No such route exists before P2-13.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOST_SOCKET_PATH } from '@club/contracts';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { loadDevicesConfig, LostSessions } from '../../src/modules/devices/index.js';
import { addressOf } from '../helpers.js';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

// ------------------------------------------------------------------ the contract

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);
let eventsId = '';
for (const name of ['common', 'identity', 'places', 'play', 'events']) {
  const schema = JSON.parse(
    readFileSync(
      new URL(`../../../../packages/contracts/schemas/${name}.schema.json`, import.meta.url),
      'utf8',
    ),
  ) as { $id: string };
  ajv.addSchema(schema);
  if (name === 'events') eventsId = schema.$id;
}
const SCHEMA_OF: Readonly<Record<string, string>> = {
  'host.authenticated': 'HostAuthenticatedEvent',
  'host.seat_state': 'HostSeatStateEvent',
  'host.config': 'HostConfigEvent',
  'host.command': 'HostCommandEvent',
  'connection.heartbeat': 'ConnectionHeartbeatEvent',
  'connection.error': 'ConnectionErrorEvent',
};

// ------------------------------------------------------------------ the PC's socket

type Data = Record<string, unknown>;

interface Frame {
  readonly type: string;
  readonly data: Data;
  readonly text: string;
}

const opened: Host[] = [];

const sessionIn = (data: Data) => (data.session as { sessionId?: string } | undefined)?.sessionId;

class Host {
  readonly frames: Frame[] = [];
  readonly bodies: { type: string }[] = [];
  closeCode: number | undefined;
  readonly closed: Promise<number>;

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (raw) => {
      const text = (raw as Buffer).toString('utf8');
      const body = JSON.parse(text) as { type: string; data: Data };
      this.bodies.push(body);
      this.frames.push({ type: body.type, data: body.data, text });
    });
    socket.on('error', () => undefined);
    this.closed = new Promise((resolve) =>
      socket.once('close', (code) => {
        this.closeCode = code;
        resolve(code);
      }),
    );
  }

  static open(): Promise<Host> {
    const socket = new WebSocket(`ws://127.0.0.1:${addressOf(api.app).port}${HOST_SOCKET_PATH}`);
    const host = new Host(socket);
    opened.push(host);
    return new Promise((resolve, reject) => {
      socket.once('open', () => resolve(host));
      socket.once('error', reject);
    });
  }

  send(message: unknown): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  async wait(type: string, from = 0, fits: (data: Data) => boolean = () => true): Promise<Frame> {
    const until = Date.now() + 5_000;
    for (;;) {
      const found = this.frames.slice(from).find((f) => f.type === type && fits(f.data));
      if (found) return found;
      const log = () =>
        this.frames
          .slice(from)
          .map((f) => f.text)
          .join();
      if (this.closeCode !== undefined) {
        throw new Error(`closed ${this.closeCode} before ${type}: ${log()}`);
      }
      if (Date.now() > until) throw new Error(`no such ${type}: ${log()}`);
      await sleep(10);
    }
  }

  /** Every session id any seat state of this socket has carried. */
  sent(): (string | undefined)[] {
    return this.frames.filter((f) => f.type === 'host.seat_state').map((f) => sessionIn(f.data));
  }

  /** The session of the last seat state. */
  current(): string | undefined {
    return this.sent().at(-1);
  }
}

// ------------------------------------------------------------------ set-up

interface Branch {
  readonly id: string;
  readonly key: string;
}

interface Pc {
  readonly id: string;
  readonly stationId: string;
  readonly mac: string;
  readonly bootId: string;
  readonly branch: Branch;
  readonly token: string;
}

const TEMP = 'fake-temp-pass-one';
const TEMP2 = 'fake-temp-pass-two';
const MINUTE = 60_000;

let api: ApiHarness;
let manager: SignedIn;
let macs = 0;
let names = 0;
/** The job's monotonic clock. */
let now = 1_000_000;

async function newBranch(): Promise<Branch> {
  const id = await api.createBranch();
  const reply = await api.request('POST', `/branches/${id}/setup-codes`, { token: manager.token });
  expect(reply.status, reply.text).toBe(201);
  return { id, key: (reply.json?.setupCode as string).split(':').pop() as string };
}

async function token(mac: string, bootId: string, key: string): Promise<string> {
  const reply = await api.request('POST', '/devices/token', {
    body: { setupKey: key, macAddress: mac, bootId, clientVersion: '1.0.0' },
  });
  expect(reply.status, reply.text).toBe(200);
  return reply.json?.accessToken as string;
}

async function newPc(at?: Branch): Promise<Pc> {
  const branch = at ?? (await newBranch());
  const n = ++macs;
  const mac = `02:12:00:00:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
  const added = await api.request('POST', '/devices/hello', {
    body: { setupKey: branch.key, macAddress: mac, clientVersion: '1.0.0' },
  });
  expect(added.status, added.text).toBe(200);
  const bootId = randomUUID();
  return {
    mac,
    bootId,
    branch,
    id: added.json?.deviceId as string,
    stationId: added.json?.stationId as string,
    token: await token(mac, bootId, branch.key),
  };
}

/** The same PC after a new start of its client service: a new boot id. */
async function rebooted(pc: Pc): Promise<Pc> {
  const bootId = randomUUID();
  return { ...pc, bootId, token: await token(pc.mac, bootId, pc.branch.key) };
}

const authenticate = (pc: Pc) => ({
  type: 'authenticate',
  accessToken: pc.token,
  bootId: pc.bootId,
  clientVersion: '1.0.0',
});

async function connect(pc: Pc): Promise<Host> {
  const host = await Host.open();
  host.send(authenticate(pc));
  await host.wait('host.authenticated');
  await host.wait('host.seat_state');
  return host;
}

async function client(pc: Pc, path: string, body?: unknown): Promise<ApiReply> {
  return api.request('POST', path, {
    token: pc.token,
    ...(body === undefined ? {} : { body }),
  });
}

const logout = (pc: Pc, sessionId: string, more: Data = {}) =>
  client(pc, '/client/logout', { sessionId, ...more });

interface Seated {
  readonly pc: Pc;
  readonly host: Host;
  readonly id: string;
}

/** A connected PC with a guest signed in through the real route. */
async function seated(at?: Branch): Promise<Seated> {
  const pc = await newPc(at);
  const host = await connect(pc);
  const reply = await client(pc, '/client/guest');
  expect(reply.status, reply.text).toBe(200);
  const id = reply.json?.sessionId as string;
  await host.wait('host.seat_state', 0, (d) => sessionIn(d) === id);
  return { pc, host, id };
}

async function seatedMember() {
  const pc = await newPc();
  const host = await connect(pc);
  const username = `p12-member-${++names}`;
  const made = await api.request('POST', '/customers', {
    token: manager.token,
    body: {
      username,
      displayName: `Display ${username}`,
      temporaryPassword: TEMP,
      consent: true,
      homeBranchId: pc.branch.id,
    },
  });
  expect(made.status, made.text).toBe(201);
  const memberId = made.json?.id as string;
  await api.query('UPDATE customers SET must_change_password = false WHERE id = $1', [memberId]);
  const reply = await client(pc, '/client/login', { username, password: TEMP });
  expect(reply.status, reply.text).toBe(200);
  const id = reply.json?.sessionId as string;
  await host.wait('host.seat_state', 0, (d) => sessionIn(d) === id);
  return { pc, host, id, memberId };
}

// ------------------------------------------------------------------ time

const job = () => api.app.get(LostSessions);
const round = () => job().runOnce();

/** The API becomes available again, as after a start: the first round only starts the count. */
async function restartApi() {
  now += 60 * MINUTE;
  return round();
}

/** The API stays available for this much longer, one round per step. */
async function pass(ms: number) {
  const pending: string[] = [];
  const ended: string[] = [];
  for (let left = ms; left > 0; left -= 15_000) {
    now += Math.min(left, 15_000);
    const done = await round();
    pending.push(...done.pending);
    ended.push(...done.ended);
  }
  return { pending, ended };
}

const silentFor = (pc: Pc, seconds: number) =>
  api.query(`UPDATE devices SET last_seen_at = now() - make_interval(secs => $2) WHERE id = $1`, [
    pc.id,
    seconds,
  ]);

/** The PC's socket is lost, and it has not been heard for this long. */
async function drop(pc: Pc, host: Host, seconds: number): Promise<void> {
  host.socket.close();
  await host.closed;
  // Its last report must be written before the silence is, or it would overwrite it.
  await sleep(1_100);
  await silentFor(pc, seconds);
}

/** Several PCs lost at once, with one wait for all of them. */
async function dropAll(seats: readonly Seated[], seconds: number): Promise<void> {
  for (const { host } of seats) {
    host.socket.close();
    await host.closed;
  }
  await sleep(1_100);
  for (const { pc } of seats) await silentFor(pc, seconds);
}

/** A seat whose PC is lost and whose session the job has made pending. */
async function lost(seat: Seated, seconds = 45): Promise<void> {
  await restartApi();
  await drop(seat.pc, seat.host, seconds);
  await pass(45_000);
  expect((await row(seat.id))?.status).toBe('pending');
}

// ------------------------------------------------------------------ looking

const one = async (sql: string, values: unknown[] = []) => (await api.query(sql, values))[0];
const row = (id: string) => one('SELECT * FROM sessions WHERE id = $1', [id]);

/** The changes after the start, in order. */
async function history(id: string): Promise<string[]> {
  const rows = await api.query(
    `SELECT type, end_reason FROM session_events WHERE session_id = $1 AND type <> 'started'
     ORDER BY occurred_at, id`,
    [id],
  );
  return rows.map(
    (r) => (r.end_reason ? `${r.type as string}:${r.end_reason as string}` : r.type) as string,
  );
}

/** Audit rows that are by this PC or about this thing. */
const auditRows = async (pc: Pc, entityId = pc.id) =>
  api.query(
    `SELECT action, changes, actor_type, entity_id FROM audit_log
     WHERE actor_id = $1 OR device_id = $1 OR entity_id = $2`,
    [pc.id, entityId],
  );
const auditCount = async (pc: Pc, entityId?: string) => (await auditRows(pc, entityId)).length;

const ended = (reason: string) => ({ status: 'ended', end_reason: reason });

/** The PC is back, and is told of no session, then or in the rounds after. */
async function returnsEmpty(pc: Pc, oldId: string): Promise<Host> {
  const host = await connect(pc);
  await pass(30_000);
  await sleep(300);
  expect(host.sent()).not.toContain(oldId);
  expect(host.current()).toBeUndefined();
  expect(host.frames.map((f) => f.text).join()).not.toContain(oldId);
  const me = await api.request('GET', '/client/me', { token: pc.token });
  expect(me.status, me.text).toBe(200);
  expect(me.json).not.toHaveProperty('session');
  return host;
}

// ------------------------------------------------------------------ held locks

const waiters = async () =>
  (
    await one(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    )
  )?.n as number;

/** Waits until `count` connections wait for a lock, or 1.5 s (the other one did not have to wait). */
async function queued(count: number): Promise<void> {
  const until = Date.now() + 1_500;
  while (Date.now() < until && (await waiters()) < count) await sleep(10);
}

/** Holds the session row while two operations queue behind it in this order, then lets them go. */
async function race<A, B>(
  sessionId: string,
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[A, B]> {
  const started = await api.sandbox.as(api.sandbox.superUrl(), async (c) => {
    await c.query('BEGIN');
    try {
      await c.query('SELECT 1 FROM sessions WHERE id = $1 FOR NO KEY UPDATE', [sessionId]);
      const a = first();
      a.catch(() => undefined);
      await queued(1);
      const b = second();
      b.catch(() => undefined);
      await queued(2);
      return { a, b };
    } finally {
      await c.query('COMMIT');
    }
  });
  return Promise.all([started.a, started.b]);
}

/** Makes every insert into `table` that fits `when` fail, while `work` runs. */
async function failing(table: string, when: string, work: () => Promise<void>): Promise<void> {
  await api.query(
    `CREATE OR REPLACE FUNCTION p12_fail() RETURNS trigger LANGUAGE plpgsql
     AS $$ BEGIN RAISE EXCEPTION 'p12 interrupted'; END $$`,
  );
  await api.query(
    `CREATE TRIGGER p12_fail BEFORE INSERT ON ${table} FOR EACH ROW WHEN (${when})
     EXECUTE FUNCTION p12_fail()`,
  );
  try {
    await work();
  } finally {
    await api.query(`DROP TRIGGER p12_fail ON ${table}`);
  }
}

beforeAll(async () => {
  api = await ApiHarness.start({
    pcConfig: {
      monotonicNow: () => now,
      lostSessions: { intervalMs: 0, maxGapMs: 15_000 },
      requestBurst: 100_000,
      hostUpgradeBurst: 100_000,
      deviceRequestBurst: 100_000,
      maxNewPerBranch: 2_000,
    },
  });
  await api.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  manager = await api.signedInOperator({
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
}, 120_000);

afterEach(async () => {
  vi.restoreAllMocks();
  const hosts = opened.splice(0);
  hosts.forEach((host) => host.socket.terminate());
  for (const host of hosts) {
    for (const [i, frame] of host.frames.entries()) {
      const def = SCHEMA_OF[frame.type];
      expect(def, `a PC got a message of type ${frame.type}`).toBeDefined();
      const validate = ajv.getSchema(`${eventsId}#/$defs/${def}`) as ValidateFunction;
      expect(validate(host.bodies[i]) ? [] : validate.errors, `${def}: ${frame.text}`).toEqual([]);
    }
  }
  // Sessions of one test are not the business of the next one's rounds.
  await api.query(
    `UPDATE sessions SET status = 'ended', end_reason = 'signed_out',
       ended_at = greatest(now(), started_at), pending_since = NULL
     WHERE status <> 'ended'`,
  );
});

afterAll(async () => {
  await api?.close();
});

// ------------------------------------------------------------------ pending and resume

describe('pending after 30 s without a heartbeat; the same boot id resumes', () => {
  it('rule-11 the first round after a start changes nothing, however long the PC is silent', async () => {
    const seat = await seated();
    await drop(seat.pc, seat.host, 3_600);
    expect(await round()).toEqual({ pending: [], ended: [] });
    expect(await row(seat.id)).toMatchObject({ status: 'active', version: 1 });
    expect(await history(seat.id)).toEqual([]);
  });

  it('rule-11 pending only past 30 s, of both the silence and the availability', async () => {
    const quiet = await seated();
    const recent = await seated();
    await restartApi();
    await dropAll([quiet], 3_600);
    await drop(recent.pc, recent.host, 10);
    expect((await pass(25_000)).pending).not.toContain(quiet.id);
    expect((await row(quiet.id))?.status).toBe('active');
    const done = await pass(10_000);
    expect(done.pending).toContain(quiet.id);
    expect(done.pending).not.toContain(recent.id);
    expect((await row(recent.id))?.status).toBe('active');
    const after = await row(quiet.id);
    expect(after).toMatchObject({ status: 'pending', end_reason: null, version: 2 });
    expect(after?.pending_since).not.toBeNull();
    expect(await history(quiet.id)).toEqual(['pending']);
  });

  it('rule-11 a PC whose socket answers is never pending or ended', async () => {
    const { pc, id } = await seated();
    await restartApi();
    await sleep(1_100);
    await silentFor(pc, 3_600);
    await pass(10 * MINUTE);
    expect(await row(id)).toMatchObject({ status: 'active', version: 1 });
    expect(await history(id)).toEqual([]);
  });

  it('rule-11 a return with the same boot id resumes it, and the PC is told', async () => {
    const seat = await seated();
    await lost(seat);
    const host = await connect(seat.pc);
    expect(host.current()).toBe(seat.id);
    const after = await row(seat.id);
    expect(after).toMatchObject({
      status: 'active',
      end_reason: null,
      pending_since: null,
      version: 3,
    });
    expect(await history(seat.id)).toEqual(['pending', 'resumed']);
    // Heard again: the rounds after leave it alone.
    await pass(5 * MINUTE);
    expect((await row(seat.id))?.status).toBe('active');
  });

  it('rule-11 lost and found again several times, it stays one session', async () => {
    const seat = await seated();
    let host = seat.host;
    for (let i = 0; i < 2; i += 1) {
      await lost({ ...seat, host });
      host = await connect(seat.pc);
      expect(host.current()).toBe(seat.id);
    }
    expect(await history(seat.id)).toEqual(['pending', 'resumed', 'pending', 'resumed']);
  });
});

// ------------------------------------------------------------------ reboot

describe('a new boot id ends the old session', () => {
  it.each(['active', 'pending'])(
    'rule-11 reboot, crash or restart of the client service: a %s session ends as pc_rebooted',
    async (status) => {
      const seat = await seated();
      if (status === 'pending') await lost(seat);
      else await drop(seat.pc, seat.host, 5);
      const again = await rebooted(seat.pc);
      const host = await returnsEmpty(again, seat.id);
      expect(await row(seat.id)).toMatchObject(ended('pc_rebooted'));
      expect((await history(seat.id)).filter((e) => e.startsWith('ended'))).toEqual([
        'ended:pc_rebooted',
      ]);
      expect(await history(seat.id)).not.toContain('resumed');
      expect(host.sent()).toEqual(host.sent().map(() => undefined));
    },
  );

  it('rule-11 an offline sign-out followed by a service restart is not resumed, and the late report adds no end', async () => {
    const seat = await seated();
    await lost(seat);
    // The sign-out made offline was in the memory of the service, which restarted before reporting it.
    const again = await rebooted(seat.pc);
    await returnsEmpty(again, seat.id);
    const before = await row(seat.id);
    expect((await logout(again, seat.id, { signedOutOffline: true })).status).toBe(204);
    expect(await row(seat.id)).toEqual(before);
    expect((await history(seat.id)).filter((e) => e.startsWith('ended'))).toHaveLength(1);
  });
});

// ------------------------------------------------------------------ the timeout

describe('the offline timeout ends a pending session', () => {
  it('rule-11 counted from the time the API became available, when that is later', async () => {
    const seat = await seated();
    await restartApi();
    await drop(seat.pc, seat.host, 3_600);
    expect((await pass(175_000)).ended).not.toContain(seat.id);
    expect((await row(seat.id))?.status).toBe('pending');
    const done = await pass(10_000);
    expect(done.ended).toContain(seat.id);
    const after = await row(seat.id);
    expect(after).toMatchObject(ended('connection_lost'));
    expect((after?.ended_at as Date).getTime()).toBeGreaterThanOrEqual(
      (after?.started_at as Date).getTime(),
    );
    expect(await history(seat.id)).toEqual(['pending', 'ended:connection_lost']);
    expect((await auditRows(seat.pc, seat.id)).map((a) => a.action)).toContain('session.ended');
    await returnsEmpty(seat.pc, seat.id);
  });

  it('rule-11 counted from the last heartbeat, when that is later', async () => {
    const seat = await seated();
    await restartApi();
    await pass(10 * MINUTE);
    await drop(seat.pc, seat.host, 165);
    await pass(5_000);
    expect((await row(seat.id))?.status).toBe('pending');
    await silentFor(seat.pc, 181);
    await pass(5_000);
    expect(await row(seat.id)).toMatchObject(ended('connection_lost'));
  });

  it.each([60, 600])('rule-11 is the timeout of the branch: %i s', async (timeout) => {
    const branch = await newBranch();
    const path = `/branches/${branch.id}/pc-settings`;
    const current = await api.request('GET', path, { token: manager.token });
    const changed = await api.request('PATCH', path, {
      token: manager.token,
      body: { version: current.json?.version, offlineTimeoutSeconds: timeout },
    });
    expect(changed.status, changed.text).toBe(200);
    const seat = await seated(branch);
    await restartApi();
    await drop(seat.pc, seat.host, 3_600);
    await pass((timeout - 5) * 1_000);
    expect((await row(seat.id))?.status).toBe('pending');
    await pass(10_000);
    expect(await row(seat.id)).toMatchObject(ended('connection_lost'));
  });

  it('rule-11 a start time ahead of the clock (clock step) does not refuse the end (P2-05 note)', async () => {
    const pc = await newPc();
    const guest = await one(
      `INSERT INTO customers (id, home_branch_id, kind, display_name)
       VALUES (uuidv7(), $1, 'guest', 'Guest') RETURNING id`,
      [pc.branch.id],
    );
    const made = await one(
      `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id, started_at)
       VALUES (uuidv7(), $1, $2, $3, 'pc', $4, now() + interval '1 hour') RETURNING id`,
      [pc.branch.id, pc.stationId, guest?.id, pc.bootId],
    );
    const id = made?.id as string;
    await restartApi();
    await silentFor(pc, 3_600);
    await pass(190_000);
    const after = await row(id);
    expect(after).toMatchObject(ended('connection_lost'));
    expect(after?.ended_at).toEqual(after?.started_at);
  });
});

// ------------------------------------------------------------------ server unavailable

describe('nothing ends while the API is down', () => {
  it('rule-11 a restart of the server gives every PC the whole timeout again', async () => {
    const seat = await seated();
    await lost(seat);
    await silentFor(seat.pc, 3_600);
    expect((await restartApi()).ended).not.toContain(seat.id);
    await pass(170_000);
    expect((await row(seat.id))?.status).toBe('pending');
    await pass(15_000);
    expect(await row(seat.id)).toMatchObject(ended('connection_lost'));
  });

  it('rule-11 a pause of more than 15 s starts the count again', async () => {
    const seat = await seated();
    await restartApi();
    await drop(seat.pc, seat.host, 3_600);
    await pass(150_000);
    now += 16_000;
    await round();
    await pass(150_000);
    expect((await row(seat.id))?.status).toBe('pending');
    await pass(45_000);
    expect(await row(seat.id)).toMatchObject(ended('connection_lost'));
  });

  it('rule-11 a round that fails on the database starts the count again', async () => {
    const seat = await seated();
    await restartApi();
    await drop(seat.pc, seat.host, 3_600);
    await pass(150_000);
    await api.query('ALTER TABLE sessions RENAME TO p12_away');
    try {
      now += 10_000;
      await expect(round()).rejects.toThrow();
    } finally {
      await api.query('ALTER TABLE p12_away RENAME TO sessions');
    }
    await pass(150_000);
    expect((await row(seat.id))?.status).toBe('pending');
    await pass(45_000);
    expect(await row(seat.id)).toMatchObject(ended('connection_lost'));
    expect(await history(seat.id)).toEqual(['pending', 'ended:connection_lost']);
  });
});

// ------------------------------------------------------------------ 15 minutes

describe('over 15 minutes away does not resume (Q36)', () => {
  it.each(['active', 'pending'])(
    'rule-11 a %s session, after a long server outage, ends and is never sent to the PC',
    async (status) => {
      const seat = await seated();
      if (status === 'pending') await lost(seat);
      else await drop(seat.pc, seat.host, 5);
      await silentFor(seat.pc, 15 * 60 + 10);
      await restartApi();
      await returnsEmpty(seat.pc, seat.id);
      expect(await row(seat.id)).toMatchObject({ status: 'ended' });
      expect(await history(seat.id)).not.toContain('resumed');
      expect((await history(seat.id)).filter((e) => e.startsWith('ended'))).toHaveLength(1);
    },
  );

  it.each(['active', 'pending'])(
    'rule-11 just under 15 minutes a %s session is still the PC’s',
    async (status) => {
      const seat = await seated();
      if (status === 'pending') await lost(seat);
      else await drop(seat.pc, seat.host, 5);
      await silentFor(seat.pc, 14 * 60 + 30);
      await restartApi();
      const host = await connect(seat.pc);
      expect(host.current()).toBe(seat.id);
      expect((await row(seat.id))?.status).toBe('active');
    },
  );
});

// ------------------------------------------------------------------ reports

describe('a PC reports a sign-out it made offline', () => {
  it('rule-10 ends the named session once, audited', async () => {
    const seat = await seated();
    await lost(seat);
    const host = await connect(seat.pc);
    const from = host.frames.length;
    expect((await logout(seat.pc, seat.id, { signedOutOffline: true })).status).toBe(204);
    expect((await logout(seat.pc, seat.id, { signedOutOffline: true })).status).toBe(204);
    await host.wait('host.seat_state', from, (d) => d.session === undefined);
    expect(await row(seat.id)).toMatchObject(ended('signed_out'));
    expect((await history(seat.id)).filter((e) => e.startsWith('ended'))).toHaveLength(1);
    expect((await auditRows(seat.pc, seat.id)).map((a) => a.action)).toContain('session.ended');
  });

  it('rule-10 is audited also when the timeout had already ended the session', async () => {
    const seat = await seated();
    await restartApi();
    await drop(seat.pc, seat.host, 200);
    await pass(190_000);
    expect(await row(seat.id)).toMatchObject(ended('connection_lost'));
    await connect(seat.pc);
    const before = await auditCount(seat.pc, seat.id);
    const unchanged = await row(seat.id);
    expect((await logout(seat.pc, seat.id, { signedOutOffline: true })).status).toBe(204);
    expect(await row(seat.id)).toEqual(unchanged);
    expect(await auditCount(seat.pc, seat.id)).toBeGreaterThan(before);
  });

  it('rule-10 can only end: it starts and resumes nothing, and touches no other seat', async () => {
    const mine = await seated();
    const theirs = await seated(mine.pc.branch);
    await lost(theirs);
    expect((await logout(mine.pc, theirs.id, { signedOutOffline: true })).status).toBe(204);
    expect((await row(theirs.id))?.status).toBe('pending');
    expect((await logout(mine.pc, randomUUID(), { signedOutOffline: true })).status).toBe(204);
    expect((await row(mine.id))?.status).toBe('active');
    expect(
      (
        await one('SELECT count(*)::int AS n FROM sessions WHERE station_id = $1', [
          mine.pc.stationId,
        ])
      )?.n,
    ).toBe(1);
  });
});

describe('a PC reports that the recovery code was used', () => {
  const used = (sessionId?: string) => ({
    type: 'recovery_used',
    ...(sessionId === undefined ? {} : { sessionId }),
  });
  const auditedMore = (pc: Pc, before: number) =>
    vi.waitFor(async () => expect(await auditCount(pc)).toBeGreaterThan(before), {
      timeout: 5_000,
    });

  it('rule-10 without a session id ends nothing, and is audited', async () => {
    const { pc, host, id } = await seated();
    const before = await auditCount(pc);
    const unchanged = await row(id);
    host.send(used());
    await auditedMore(pc, before);
    await sleep(500);
    expect(await row(id)).toEqual(unchanged);
    expect(await history(id)).toEqual([]);
    expect(host.current()).toBe(id);
    expect(host.closeCode).toBeUndefined();
  });

  it('rule-10 with a session id ends that session, audited, and the PC is told', async () => {
    const { pc, host, id } = await seated();
    const before = await auditCount(pc, id);
    const from = host.frames.length;
    host.send(used(id));
    await host.wait('host.seat_state', from, (d) => d.session === undefined);
    expect(await row(id)).toMatchObject(ended('recovery_code_used'));
    expect(await history(id)).toEqual(['ended:recovery_code_used']);
    expect(await auditCount(pc, id)).toBeGreaterThan(before);
  });

  it('rule-11 repeated, ends it once and does not fill the audit log', async () => {
    const { pc, host, id } = await seated();
    const before = await auditCount(pc, id);
    for (let i = 0; i < 6; i += 1) host.send(used(id));
    for (let i = 0; i < 6; i += 1) host.send(used());
    // A stall of over 1 s (the default wait) is not a lost report. A lost one never ends the
    // session: the server logs `host socket message failed` and closes the socket (1013).
    await vi.waitFor(
      async () =>
        expect((await row(id))?.status, `socket close code: ${host.closeCode}`).toBe('ended'),
      { timeout: 5_000 },
    );
    await sleep(1_000);
    expect(await history(id)).toEqual(['ended:recovery_code_used']);
    const added = (await auditCount(pc, id)) - before;
    expect(added).toBeGreaterThanOrEqual(1);
    // The end of the session, and at most one more record of the report itself.
    expect(added).toBeLessThanOrEqual(3);
  });

  it('rule-10 naming the session of another PC, also of another branch, ends nothing', async () => {
    const mine = await seated();
    const near = await seated(mine.pc.branch);
    const far = await seated();
    const before = await auditCount(mine.pc);
    for (const other of [near, far]) mine.host.send(used(other.id));
    mine.host.send(used(randomUUID()));
    await auditedMore(mine.pc, before);
    await sleep(1_000);
    for (const seat of [mine, near, far]) {
      expect(await row(seat.id)).toMatchObject({ status: 'active', version: 1 });
      expect(await history(seat.id)).toEqual([]);
    }
  });

  it('rule-11 sent after a reconnect, ends the resumed session; a later one is not ended by it', async () => {
    const seat = await seated();
    await lost(seat);
    const host = await connect(seat.pc);
    host.send(used(seat.id));
    await vi.waitFor(
      async () =>
        expect((await row(seat.id))?.status, `socket close code: ${host.closeCode}`).toBe('ended'),
      { timeout: 5_000 },
    );
    const next = await client(seat.pc, '/client/guest');
    expect(next.status, next.text).toBe(200);
    host.send(used(seat.id));
    await sleep(700);
    expect((await row(next.json?.sessionId as string))?.status).toBe('active');
  });
});

// ------------------------------------------------------------------ replaced and refused sockets

describe('a replaced or refused socket resumes nothing', () => {
  const stillPending = async (id: string) => {
    expect((await row(id))?.status).toBe('pending');
    expect(await history(id)).not.toContain('resumed');
  };

  it('rule-10 refused: a boot id that is not the token’s', async () => {
    const seat = await seated();
    await lost(seat);
    const host = await Host.open();
    host.send({ ...authenticate(seat.pc), bootId: randomUUID() });
    await host.closed;
    await stillPending(seat.id);
    expect(host.sent()).toEqual([]);
  });

  it('rule-10 refused: no valid token', async () => {
    const seat = await seated();
    await lost(seat);
    const host = await Host.open();
    host.send({ ...authenticate(seat.pc), accessToken: `${seat.pc.token}x` });
    await host.closed;
    await stillPending(seat.id);
  });

  it('rule-10 refused: a second connection while the first answers', async () => {
    const seat = await seated();
    await api.query(`UPDATE sessions SET status = 'pending', pending_since = now() WHERE id = $1`, [
      seat.id,
    ]);
    const other = await Host.open();
    other.send(authenticate(seat.pc));
    expect(await other.closed).toBe(4409);
    await sleep(500);
    await stillPending(seat.id);
    expect(other.sent()).toEqual([]);
  });

  it('rule-10 replaced: what the old half-open socket still had on its way resumes nothing', async () => {
    const seat = await seated();
    seat.host.socket.pause();
    const real = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => real() + 30_001);
    await connect(seat.pc);
    await sleep(1_200);
    await api.query(`UPDATE sessions SET status = 'pending', pending_since = now() WHERE id = $1`, [
      seat.id,
    ]);
    seat.host.send({ type: 'heartbeat', bootId: seat.pc.bootId, clientVersion: '1.0.0' });
    seat.host.send(authenticate(seat.pc));
    seat.host.socket.resume();
    await seat.host.closed;
    await sleep(500);
    await stillPending(seat.id);
  });
});

// ------------------------------------------------------------------ disable and password reset

const version = async (memberId: string) =>
  (await one('SELECT version FROM customers WHERE id = $1', [memberId]))?.version as number;

const STAFF = [
  [
    'a disable',
    'member_disabled',
    async (id: string) =>
      api.request('POST', `/customers/${id}/disable`, {
        token: manager.token,
        body: { version: await version(id), reason: 'fake reason' },
      }),
  ],
  [
    'a password reset',
    'password_reset',
    async (id: string) =>
      api.request('POST', `/customers/${id}/reset-password`, {
        token: manager.token,
        body: { version: await version(id), temporaryPassword: TEMP2 },
      }),
  ],
] as const;

describe.each(STAFF)('a pending session and %s', (_what, reason, act) => {
  it(`rule-11 ended by it (${reason}), is never resumed: the PC gets the seat without a session`, async () => {
    const seat = await seatedMember();
    await lost(seat);
    expect((await act(seat.memberId)).status).toBe(200);
    await returnsEmpty(seat.pc, seat.id);
    expect(await row(seat.id)).toMatchObject(ended(reason));
    expect(await history(seat.id)).toEqual(['pending', `ended:${reason}`]);
  });

  it.each(['the staff action first', 'the resume first'])(
    'rule-11 at the same moment as the return, %s: one end, nothing after it',
    async (order) => {
      const seat = await seatedMember();
      await lost(seat);
      const host = await Host.open();
      const resume = async () => {
        host.send(authenticate(seat.pc));
        await host.wait('host.seat_state');
      };
      const staff = () => act(seat.memberId);
      const reply =
        order === 'the staff action first'
          ? (await race(seat.id, staff, resume))[0]
          : (await race(seat.id, resume, staff))[1];
      expect(reply.status, reply.text).toBe(200);
      await vi.waitFor(() => expect(host.current()).toBeUndefined(), { timeout: 10_000 });
      expect(await row(seat.id)).toMatchObject(ended(reason));
      const events = await history(seat.id);
      expect(events.filter((e) => e.startsWith('ended'))).toEqual([`ended:${reason}`]);
      expect(events.at(-1)).toBe(`ended:${reason}`);
      expect(events.filter((e) => e === 'resumed').length).toBeLessThanOrEqual(1);
      if (order === 'the staff action first') {
        expect(events).not.toContain('resumed');
        expect(host.sent(), host.frames.map((f) => f.text).join('\n')).not.toContain(seat.id);
      }
    },
  );
});

// ------------------------------------------------------------------ resume against the job

describe('a resume at the same moment as the timeout job', () => {
  async function overdue() {
    const seat = await seated();
    await lost(seat);
    // Due at the next round: past the 180 s of both clocks, well under 15 minutes.
    await pass(140_000);
    await silentFor(seat.pc, 300);
    expect((await row(seat.id))?.status).toBe('pending');
    now += 10_000;
    return seat;
  }

  async function oneOutcome(seat: Seated, host: Host) {
    await sleep(500);
    const after = await row(seat.id);
    const events = await history(seat.id);
    expect(events).toHaveLength(2);
    if (after?.status === 'active') {
      expect(events).toEqual(['pending', 'resumed']);
      expect(host.current()).toBe(seat.id);
    } else {
      expect(after).toMatchObject(ended('connection_lost'));
      expect(events).toEqual(['pending', 'ended:connection_lost']);
      expect(host.current()).toBeUndefined();
    }
  }

  it.each(['the job first', 'the resume first'])(
    'rule-11 %s: one outcome and one event',
    async (order) => {
      const seat = await overdue();
      const host = await Host.open();
      const resume = async () => {
        host.send(authenticate(seat.pc));
        await host.wait('host.seat_state');
      };
      if (order === 'the job first') await race(seat.id, round, resume);
      else await race(seat.id, resume, round);
      await oneOutcome(seat, host);
    },
  );

  it('rule-11 unordered, eight times over: always one outcome and one event', async () => {
    for (let i = 0; i < 8; i += 1) {
      const seat = await overdue();
      const host = await Host.open();
      host.send(authenticate(seat.pc));
      if (i % 2 === 1) await sleep(i * 3);
      await Promise.all([round(), host.wait('host.seat_state')]);
      await oneOutcome(seat, host);
      host.socket.terminate();
    }
  }, 120_000);
});

// ------------------------------------------------------------------ twice and interrupted

describe('the job run twice or interrupted never ends twice and loses no event', () => {
  async function several(count = 4): Promise<Seated[]> {
    const branch = await newBranch();
    const seats: Seated[] = [];
    for (let i = 0; i < count; i += 1) seats.push(await seated(branch));
    await restartApi();
    await dropAll(seats, 3_600);
    return seats;
  }

  it('rule-11 five rounds at once, at both steps: one pending and one end each', async () => {
    const seats = await several();
    await pass(25_000);
    now += 10_000;
    const first = await Promise.all(Array.from({ length: 5 }, round));
    const pended = first.flatMap((r) => r.pending);
    await pass(135_000);
    now += 15_000;
    const second = await Promise.all(Array.from({ length: 5 }, round));
    const gone = second.flatMap((r) => r.ended);
    for (const { id, pc } of seats) {
      expect(pended.filter((x) => x === id)).toHaveLength(1);
      expect(gone.filter((x) => x === id)).toHaveLength(1);
      expect(await history(id)).toEqual(['pending', 'ended:connection_lost']);
      expect((await auditRows(pc, id)).filter((a) => a.action === 'session.ended')).toHaveLength(1);
    }
  });

  it.each([
    ['session_events', `NEW.type = 'ended'`],
    ['audit_log', `NEW.action = 'session.ended'`],
  ])(
    'rule-11 cut off while writing to %s: the session is not ended without its records',
    async (table, when) => {
      const seats = await several(2);
      await pass(175_000);
      await failing(table, when, async () => {
        now += 10_000;
        await round().catch(() => undefined);
        for (const { id } of seats) {
          expect((await row(id))?.status).toBe('pending');
          expect(await history(id)).toEqual(['pending']);
        }
      });
      await restartApi();
      await pass(195_000);
      for (const { id, pc } of seats) {
        expect(await history(id)).toEqual(['pending', 'ended:connection_lost']);
        expect((await auditRows(pc, id)).filter((a) => a.action === 'session.ended')).toHaveLength(
          1,
        );
      }
    },
  );

  it('rule-11 its database connection killed mid-round, the next rounds end it once', async () => {
    const [seat] = await several(1);
    const { id } = seat as Seated;
    await pass(175_000);
    await api.sandbox.as(api.sandbox.superUrl(), async (c) => {
      await c.query('BEGIN');
      await c.query('SELECT 1 FROM sessions WHERE id = $1 FOR NO KEY UPDATE', [id]);
      now += 10_000;
      const running = round().catch(() => undefined);
      await queued(1);
      await api.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      await running;
      await c.query('COMMIT');
    });
    expect((await row(id))?.status).toBe('pending');
    await restartApi();
    await pass(195_000);
    expect(await history(id)).toEqual(['pending', 'ended:connection_lost']);
  });

  it('rule-11 a resume cut off before its event is written resumes nothing and sends no session', async () => {
    const seat = await seated();
    await lost(seat);
    const host = await Host.open();
    await failing('session_events', `NEW.type = 'resumed'`, async () => {
      host.send(authenticate(seat.pc));
      await sleep(1_000);
      expect((await row(seat.id))?.status).toBe('pending');
      expect(host.sent()).not.toContain(seat.id);
    });
    host.socket.terminate();
    await sleep(300);
    const again = await connect(seat.pc);
    expect(again.current()).toBe(seat.id);
    expect(await history(seat.id)).toEqual(['pending', 'resumed']);
  });
});

// ------------------------------------------------------------------ the job is scheduled

describe('the job in the running API', () => {
  it('rule-11 runs every 5 s by default, with a largest pause of 15 s', () => {
    expect(loadDevicesConfig({ PC_SERVER_NAME: 'club.example.test' }).lostSessions).toEqual({
      intervalMs: 5_000,
      maxGapMs: 15_000,
    });
  });

  it('rule-11 runs by its own timer, without anyone calling it', async () => {
    const main = api;
    let time = 5_000;
    const other = await ApiHarness.start({
      pcConfig: { monotonicNow: () => time, lostSessions: { intervalMs: 20, maxGapMs: 15_000 } },
    });
    // The helpers above work on `api`.
    api = other;
    try {
      await other.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
      const mainManager = manager;
      manager = await other.signedInOperator({
        assignments: [{ permissions: ['devices.manage'] }],
      });
      try {
        const seat = await seated();
        await drop(seat.pc, seat.host, 3_600);
        await vi.waitFor(
          async () => {
            time += 2_000;
            expect((await row(seat.id))?.status).toBe('ended');
          },
          { timeout: 30_000, interval: 100 },
        );
        expect(await history(seat.id)).toEqual(['pending', 'ended:connection_lost']);
      } finally {
        manager = mainManager;
      }
    } finally {
      opened.splice(0).forEach((host) => host.socket.terminate());
      api = main;
      await other.close();
    }
  }, 120_000);
});
