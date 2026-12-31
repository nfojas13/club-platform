// Acceptance tests of P2-13 (staff seat actions and PC commands), written from the criteria and notes
// in docs/PLAN.md, spec rules 1, 10 and 11, the contract and ADRs 0024 and 0027, not from the
// builder's code. Every password here is made up.
//
// Real sockets on 127.0.0.1; every frame a PC gets and every answer of the four operations is checked
// against the contract. The lost-session job runs only when a test calls it, on a monotonic clock
// moved by hand. Races are forced by holding a row from a second connection.
//
// Lines starting with "[P2-13 observed]" record answers that the contract does not fix.
//
// Not covered: a real PC that restarts or shuts down; waking a seat through the LAN helper (P2-15);
// a move of a session to another station (no operation in Phase 2).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOST_SOCKET_PATH } from '@club/contracts';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { DeviceRate } from '../../src/modules/devices/device-rate.js';
import { HostSockets } from '../../src/modules/devices/host-sockets.service.js';
import { LostSessions } from '../../src/modules/devices/index.js';
import { LiveHosts } from '../../src/modules/devices/live-hosts.js';
import { COMMAND_LIFE_SECONDS } from '../../src/modules/devices/station-actions.service.js';
import { addressOf } from '../helpers.js';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

// ------------------------------------------------------------------ the contract

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);
const schemaIds: Record<string, string> = {};
for (const name of ['common', 'identity', 'places', 'play', 'events']) {
  const schema = JSON.parse(
    readFileSync(
      new URL(`../../../../packages/contracts/schemas/${name}.schema.json`, import.meta.url),
      'utf8',
    ),
  ) as { $id: string };
  ajv.addSchema(schema);
  schemaIds[name] = schema.$id;
}
const EVENT_SCHEMA: Readonly<Record<string, string>> = {
  'host.authenticated': 'HostAuthenticatedEvent',
  'host.seat_state': 'HostSeatStateEvent',
  'host.config': 'HostConfigEvent',
  'host.command': 'HostCommandEvent',
  'connection.heartbeat': 'ConnectionHeartbeatEvent',
  'connection.error': 'ConnectionErrorEvent',
};

function matches(file: string, def: string, value: unknown, text: string): void {
  const validate = ajv.getSchema(`${schemaIds[file]}#/$defs/${def}`) as ValidateFunction;
  expect(validate(value) ? [] : validate.errors, `${def}: ${text}`).toEqual([]);
}

// ------------------------------------------------------------------ the PC's socket

type Data = Record<string, unknown>;

interface Frame {
  readonly type: string;
  readonly data: Data;
  readonly body: unknown;
  readonly text: string;
}

const opened: Host[] = [];

const sessionIn = (data: Data) => (data.session as { sessionId?: string } | undefined)?.sessionId;

class Host {
  readonly frames: Frame[] = [];
  closeCode: number | undefined;
  readonly closed: Promise<number>;

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (raw) => {
      const text = (raw as Buffer).toString('utf8');
      const body = JSON.parse(text) as { type: string; data: Data };
      this.frames.push({ type: body.type, data: body.data, body, text });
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

  seats(): Data[] {
    return this.frames.filter((f) => f.type === 'host.seat_state').map((f) => f.data);
  }

  /** The last seat state. */
  state(): Data | undefined {
    return this.seats().at(-1);
  }

  current(): string | undefined {
    const state = this.state();
    return state && sessionIn(state);
  }

  commands(): Data[] {
    return this.frames.filter((f) => f.type === 'host.command').map((f) => f.data);
  }

  async drop(): Promise<void> {
    this.socket.close();
    await this.closed;
    await sleep(100);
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

interface Member {
  readonly id: string;
  readonly username: string;
}

const TEMP = 'fake-temp-pass-one';
const TEMP2 = 'fake-temp-pass-two';
const MINUTE = 60_000;
const ALL = [
  'devices.manage',
  'hosts.view',
  'hosts.manage',
  'hosts.control',
  'sessions.manage',
  'customers.view',
  'customers.manage',
] as const;

let api: ApiHarness;
let manager: SignedIn;
let macs = 0;
let names = 0;
let now = 1_000_000;

async function newBranch(): Promise<Branch> {
  const id = await api.createBranch();
  const reply = await api.request('POST', `/branches/${id}/setup-codes`, { token: manager.token });
  expect(reply.status, reply.text).toBe(201);
  return { id, key: (reply.json?.setupCode as string).split(':').pop() as string };
}

async function deviceToken(mac: string, bootId: string, key: string): Promise<string> {
  const reply = await api.request('POST', '/devices/token', {
    body: { setupKey: key, macAddress: mac, bootId, clientVersion: '1.0.0' },
  });
  expect(reply.status, reply.text).toBe(200);
  return reply.json?.accessToken as string;
}

async function newPc(at?: Branch): Promise<Pc> {
  const branch = at ?? (await newBranch());
  const n = ++macs;
  const mac = `02:13:00:00:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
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
    token: await deviceToken(mac, bootId, branch.key),
  };
}

async function rebooted(pc: Pc): Promise<Pc> {
  const bootId = randomUUID();
  return { ...pc, bootId, token: await deviceToken(pc.mac, bootId, pc.branch.key) };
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

async function livePc(at?: Branch): Promise<{ pc: Pc; host: Host }> {
  const pc = await newPc(at);
  return { pc, host: await connect(pc) };
}

/** A seat that never had a PC. */
async function bareStation(branchId: string): Promise<string> {
  const row = await one(
    `INSERT INTO stations (id, branch_id, number, name)
     SELECT uuidv7(), $1, coalesce(max(number), 0) + 1, 'No PC' FROM stations WHERE branch_id = $1
     RETURNING id`,
    [branchId],
  );
  return row?.id as string;
}

async function newMember(homeBranchId: string, temporary = false): Promise<Member> {
  const username = `p13-member-${++names}`;
  const reply = await api.request('POST', '/customers', {
    token: manager.token,
    body: {
      username,
      displayName: `Display ${username}`,
      temporaryPassword: TEMP,
      consent: true,
      homeBranchId,
    },
  });
  expect(reply.status, reply.text).toBe(201);
  const id = reply.json?.id as string;
  if (!temporary) {
    await api.query('UPDATE customers SET must_change_password = false WHERE id = $1', [id]);
  }
  return { id, username };
}

// ------------------------------------------------------------------ the four operations

interface As {
  readonly token?: string;
  readonly key?: string;
}

async function post(path: string, body: unknown, as: As = {}): Promise<ApiReply> {
  return api.request('POST', path, {
    token: as.token ?? manager.token,
    body,
    ...(as.key === undefined ? {} : { headers: { 'idempotency-key': as.key } }),
  });
}

const sessionsPath = (branch: string, station: string) =>
  `/branches/${branch}/stations/${station}/sessions`;
const endPath = (branch: string, session: string) => `/branches/${branch}/sessions/${session}/end`;
const commandPath = (branch: string, station: string) =>
  `/branches/${branch}/stations/${station}/commands`;
const statePath = (branch: string, station: string) =>
  `/branches/${branch}/stations/${station}/service-state`;

async function start(pc: Pc, body: Data = { kind: 'guest' }, as?: As): Promise<ApiReply> {
  const reply = await post(sessionsPath(pc.branch.id, pc.stationId), body, as);
  if (reply.status === 201) matches('play', 'Session', reply.json, reply.text);
  return reply;
}

const startMember = (pc: Pc, member: Member, as?: As) =>
  start(pc, { kind: 'member', customerId: member.id }, as);

async function end(pc: Pc, sessionId: string, version = 1, as?: As): Promise<ApiReply> {
  const reply = await post(endPath(pc.branch.id, sessionId), { version }, as);
  if (reply.status === 200) matches('play', 'Session', reply.json, reply.text);
  return reply;
}

async function command(pc: Pc, type: string, more: Data = {}, as?: As): Promise<ApiReply> {
  const reply = await post(commandPath(pc.branch.id, pc.stationId), { type, ...more }, as);
  if (reply.status === 200) matches('play', 'StationCommandResult', reply.json, reply.text);
  return reply;
}

async function service(
  pc: Pick<Pc, 'branch' | 'stationId'>,
  serviceState: string,
  version?: number,
  as?: As,
): Promise<ApiReply> {
  const reply = await post(
    statePath(pc.branch.id, pc.stationId),
    { version: version ?? (await versionOf('stations', pc.stationId)), serviceState },
    as,
  );
  if (reply.status === 200) matches('places', 'Station', reply.json, reply.text);
  return reply;
}

const outcome = (r: ApiReply) => [r.status, r.json?.code];

function created(reply: ApiReply): string {
  expect(reply.status, reply.text).toBe(201);
  return reply.json?.id as string;
}

function sent(reply: ApiReply): string {
  expect(reply.status, reply.text).toBe(200);
  return reply.json?.commandId as string;
}

/** A guest signed in by staff, and the PC told of it. */
async function seated(at?: Branch) {
  const { pc, host } = await livePc(at);
  const id = created(await start(pc));
  await host.wait('host.seat_state', 0, (d) => sessionIn(d) === id);
  return { pc, host, id };
}

/** A PC call of `/client`. */
const client = (pc: Pc, path: string, body?: unknown) =>
  api.request('POST', path, { token: pc.token, ...(body === undefined ? {} : { body }) });

const custVersion = (id: string) => versionOf('customers', id);
const disable = async (member: Member) =>
  post(`/customers/${member.id}/disable`, {
    version: await custVersion(member.id),
    reason: 'fake reason',
  });
const resetPassword = async (member: Member) =>
  post(`/customers/${member.id}/reset-password`, {
    version: await custVersion(member.id),
    temporaryPassword: TEMP2,
  });
const deviceAct = async (pc: Pc, action: string, extra: object = {}) =>
  post(`/branches/${pc.branch.id}/devices/${pc.id}/${action}`, {
    version: await versionOf('devices', pc.id),
    ...extra,
  });
const retire = async (branchId: string, stationId: string) =>
  api.request(
    'DELETE',
    `/branches/${branchId}/stations/${stationId}?version=${await versionOf('stations', stationId)}`,
    { token: manager.token },
  );

// ------------------------------------------------------------------ looking

const one = async (sql: string, values: unknown[] = []) => (await api.query(sql, values))[0];
const sessionRow = (id: string) => one('SELECT * FROM sessions WHERE id = $1', [id]);
const stationRow = (id: string) => one('SELECT * FROM stations WHERE id = $1', [id]);
const openAt = (stationId: string) =>
  api.query(`SELECT * FROM sessions WHERE station_id = $1 AND status <> 'ended'`, [stationId]);
const sessionsAt = (stationId: string) =>
  api.query('SELECT * FROM sessions WHERE station_id = $1', [stationId]);
const sessionsOf = (customerId: string) =>
  api.query('SELECT * FROM sessions WHERE customer_id = $1', [customerId]);
const commandsAt = (stationId: string) =>
  api.query('SELECT * FROM host_commands WHERE station_id = $1 ORDER BY requested_at, id', [
    stationId,
  ]);
const commandRow = (id: string) => one('SELECT * FROM host_commands WHERE id = $1', [id]);

async function versionOf(table: 'stations' | 'devices' | 'customers', id: string) {
  return (await one(`SELECT version FROM ${table} WHERE id = $1`, [id]))?.version as number;
}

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

const auditBy = (operatorId: string) =>
  api.query(
    `SELECT * FROM audit_log WHERE actor_id = $1 AND action NOT LIKE 'operator%' ORDER BY id`,
    [operatorId],
  );

const ended = (reason: string) => ({ status: 'ended', end_reason: reason });

/** A fresh operator, so that its audit rows are those of one test. */
const operator = (branchId?: string, permissions: readonly (typeof ALL)[number][] = ALL) =>
  api.signedInOperator({
    assignments: [{ permissions, ...(branchId === undefined ? {} : { branchId }) }],
  });

// ------------------------------------------------------------------ time and locks

const job = () => api.app.get(LostSessions);
const round = () => job().runOnce();

async function restartApi() {
  now += 60 * MINUTE;
  return round();
}

async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 15_000) {
    now += Math.min(left, 15_000);
    await round();
  }
}

const silentFor = (pc: Pc, seconds: number) =>
  api.query(`UPDATE devices SET last_seen_at = now() - make_interval(secs => $2) WHERE id = $1`, [
    pc.id,
    seconds,
  ]);

/** The PC is lost and the job has made its session pending. */
async function lost(seat: { pc: Pc; host: Host; id: string }): Promise<void> {
  await restartApi();
  await seat.host.drop();
  await sleep(1_100);
  await silentFor(seat.pc, 45);
  await pass(45_000);
  expect((await sessionRow(seat.id))?.status).toBe('pending');
}

const waiters = async () =>
  (
    await one(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    )
  )?.n as number;

/**
 * True once `count` connections wait for a lock. False when `reply` answered first or nothing
 * waited in 3 s.
 */
async function queued(count: number, reply: Promise<unknown>): Promise<boolean> {
  let answered = false;
  void reply.then(
    () => (answered = true),
    () => (answered = true),
  );
  const until = Date.now() + 3_000;
  while (Date.now() < until) {
    if ((await waiters()) >= count) return true;
    if (answered) return false;
    await sleep(10);
  }
  return false;
}

type Table = 'customers' | 'stations' | 'devices' | 'sessions';

/** Holds one row while `work` queues operations behind it, then commits. */
async function holding<T>(
  table: Table,
  id: string,
  work: (run: (sql: string, values?: unknown[]) => Promise<unknown>) => Promise<T>,
): Promise<T> {
  return api.sandbox.as(api.sandbox.superUrl(), async (c) => {
    await c.query('BEGIN');
    try {
      await c.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR NO KEY UPDATE`, [id]);
      return await work((sql, values) => c.query(sql, values as unknown[]));
    } finally {
      await c.query('COMMIT');
    }
  });
}

/** Holds a row, queues `first` and then `second` behind it, and lets them go. */
async function race<A, B>(
  table: Table,
  id: string,
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<{ a: A; b: B; waited: [boolean, boolean] }> {
  const run = await holding(table, id, async () => {
    const a = first();
    a.catch(() => undefined);
    const one_ = await queued(1, a);
    const b = second();
    b.catch(() => undefined);
    const two = await queued(2, b);
    return { a, b, waited: [one_, two] as [boolean, boolean] };
  });
  return { a: await run.a, b: await run.b, waited: run.waited };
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
  manager = await api.signedInOperator({ assignments: [{ permissions: ALL }] });
}, 120_000);

afterEach(async () => {
  vi.restoreAllMocks();
  const hosts = opened.splice(0);
  hosts.forEach((host) => host.socket.terminate());
  for (const host of hosts) {
    for (const frame of host.frames) {
      const def = EVENT_SCHEMA[frame.type];
      expect(def, `a PC got a message of type ${frame.type}`).toBeDefined();
      matches('events', def as string, frame.body, frame.text);
    }
  }
  await api.query(
    `UPDATE sessions SET status = 'ended', end_reason = 'signed_out',
       ended_at = greatest(now(), started_at), pending_since = NULL
     WHERE status <> 'ended'`,
  );
});

afterAll(async () => {
  await api?.close();
});

// ------------------------------------------------------------------ sign in and sign out

describe('staff sign a member or guest in to an idle, connected PC', () => {
  it('rule-01 a guest: started by the operator on the socket boot id, and the PC is told', async () => {
    const { pc, host } = await livePc();
    const staff = await operator(pc.branch.id, ['sessions.manage']);
    await silentFor(pc, 3_600);
    const reply = await start(pc, { kind: 'guest' }, staff);
    const id = created(reply);
    expect(reply.json).toMatchObject({
      branchId: pc.branch.id,
      stationId: pc.stationId,
      status: 'active',
      startedBy: 'operator',
      version: 1,
      customer: { kind: 'guest' },
    });
    await host.wait('host.seat_state', 0, (d) => sessionIn(d) === id);
    expect(await sessionRow(id)).toMatchObject({
      started_by: 'operator',
      started_by_operator_id: staff.id,
      boot_id: pc.bootId,
    });
    expect(api.app.get(LiveHosts).current(pc.id)?.bootId).toBe(pc.bootId);
    // P2-12 note: silence never predates the session.
    const seen = (await one('SELECT last_seen_at FROM devices WHERE id = $1', [pc.id]))
      ?.last_seen_at as Date;
    expect(Date.now() - seen.getTime()).toBeLessThan(60_000);
  });

  it('rule-01 a member, also of another home branch', async () => {
    const { pc, host } = await livePc();
    const member = await newMember(await api.createBranch());
    const reply = await startMember(pc, member);
    const id = created(reply);
    expect(reply.json?.customer).toMatchObject({ id: member.id, kind: 'member' });
    await host.wait('host.seat_state', 0, (d) => sessionIn(d) === id);
  });

  it('rule-01 an offline PC is refused: station_offline, and no guest record is left', async () => {
    const pc = await newPc();
    const guests = `SELECT count(*)::int AS n FROM customers WHERE kind = 'guest'`;
    const before = (await one(guests))?.n;
    expect(outcome(await start(pc))).toEqual([409, 'station_offline']);
    const host = await connect(pc);
    await host.drop();
    expect(outcome(await start(pc))).toEqual([409, 'station_offline']);
    const bare = await bareStation(pc.branch.id);
    const reply = await post(sessionsPath(pc.branch.id, bare), { kind: 'guest' });
    expect([404, 409], reply.text).toContain(reply.status);
    expect(await sessionsAt(pc.stationId)).toEqual([]);
    expect((await one(guests))?.n).toBe(before);
  });

  it('rule-01 a seat in use: station_in_use', async () => {
    const seat = await seated();
    expect(outcome(await start(seat.pc))).toEqual([409, 'station_in_use']);
    expect(await openAt(seat.pc.stationId)).toHaveLength(1);
  });

  it('rule-01 a member active elsewhere: member_in_use; disabled: member_disabled', async () => {
    const first = await livePc();
    const second = await livePc(first.pc.branch);
    const member = await newMember(first.pc.branch.id);
    created(await startMember(first.pc, member));
    expect(outcome(await startMember(second.pc, member))).toEqual([409, 'member_in_use']);
    const disabled = await newMember(first.pc.branch.id);
    expect((await disable(disabled)).status).toBe(200);
    expect(outcome(await startMember(second.pc, disabled))).toEqual([409, 'member_disabled']);
    expect(await sessionsAt(second.pc.stationId)).toEqual([]);
  });

  it('rule-11 a pending session of the member elsewhere is ended (signed_in_elsewhere)', async () => {
    const first = await livePc();
    const second = await livePc();
    const member = await newMember(first.pc.branch.id);
    const old = created(await startMember(first.pc, member));
    await api.query(`UPDATE sessions SET status = 'pending', pending_since = now() WHERE id = $1`, [
      old,
    ]);
    const next = created(await startMember(second.pc, member));
    expect(await sessionRow(old)).toMatchObject(ended('signed_in_elsewhere'));
    expect((await sessionRow(next))?.status).toBe('active');
  });

  it('rule-01 maintenance: station_unavailable; guest sign-in off: guest_sign_in_off', async () => {
    const { pc } = await livePc();
    expect((await service(pc, 'maintenance')).status).toBe(200);
    expect(outcome(await start(pc))).toEqual([409, 'station_unavailable']);
    expect((await service(pc, 'in_service')).status).toBe(200);
    const path = `/branches/${pc.branch.id}/pc-settings`;
    const current = await api.request('GET', path, { token: manager.token });
    const changed = await api.request('PATCH', path, {
      token: manager.token,
      body: { version: current.json?.version, guestSignInEnabled: false },
    });
    expect(changed.status, changed.text).toBe(200);
    expect(outcome(await start(pc))).toEqual([409, 'guest_sign_in_off']);
    expect(await sessionsAt(pc.stationId)).toEqual([]);
  });

  it('rule-10 kind and customerId: required for a member, refused for a guest', async () => {
    const { pc } = await livePc();
    const member = await newMember(pc.branch.id);
    for (const body of [
      { kind: 'member' },
      { kind: 'guest', customerId: member.id },
      { kind: 'member', customerId: member.id, extra: 1 },
      { kind: 'operator' },
    ]) {
      const reply = await start(pc, body);
      expect([400, 422], `${JSON.stringify(body)}: ${reply.text}`).toContain(reply.status);
    }
    expect(await sessionsAt(pc.stationId)).toEqual([]);
  });

  it('rule-01 kind member with an unknown id or a guest id starts nothing', async () => {
    const seat = await seated();
    const guestId = (await sessionRow(seat.id))?.customer_id as string;
    expect((await end(seat.pc, seat.id)).status).toBe(200);
    for (const customerId of [randomUUID(), guestId]) {
      const reply = await start(seat.pc, { kind: 'member', customerId });
      console.log(`[P2-13 observed] member id that is no member: ${reply.status} ${reply.text}`);
      expect([404, 409, 422], reply.text).toContain(reply.status);
    }
    expect(await openAt(seat.pc.stationId)).toEqual([]);
  });

  it('rule-01 a member with a temporary password, signed in by staff (observed)', async () => {
    const { pc, host } = await livePc();
    const member = await newMember(pc.branch.id, true);
    const reply = await startMember(pc, member);
    console.log(`[P2-13 observed] staff sign-in with temporary password: ${reply.status}`);
    if (reply.status === 201) await end(pc, reply.json?.id as string);
    // Whatever staff may do, the password stays temporary: the PC still asks for a new one.
    await host.wait('host.seat_state');
    const login = await client(pc, '/client/login', {
      username: member.username,
      password: TEMP,
    });
    expect(outcome(login)).toEqual([403, 'password_change_required']);
  });
});

describe('staff sign out any session', () => {
  it('rule-01 an active one: ended_by_operator once, and the PC is told', async () => {
    const seat = await seated();
    const from = seat.host.frames.length;
    const reply = await end(seat.pc, seat.id);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.json).toMatchObject({
      id: seat.id,
      status: 'ended',
      endReason: 'ended_by_operator',
    });
    await seat.host.wait('host.seat_state', from, (d) => d.session === undefined);
    expect(await history(seat.id)).toEqual(['ended:ended_by_operator']);
  });

  it('rule-01 a pending one, on an offline PC, which gets no session back', async () => {
    const seat = await seated();
    await lost(seat);
    const reply = await end(seat.pc, seat.id, 2);
    expect(reply.status, reply.text).toBe(200);
    expect(await history(seat.id)).toEqual(['pending', 'ended:ended_by_operator']);
    const host = await connect(seat.pc);
    await sleep(500);
    expect(host.seats().map(sessionIn)).not.toContain(seat.id);
  });

  it('rule-11 a session that has ended is returned unchanged, whatever the version', async () => {
    const seat = await seated();
    const first = await end(seat.pc, seat.id);
    const row = await sessionRow(seat.id);
    for (const version of [1, 2, 99]) {
      const again = await end(seat.pc, seat.id, version);
      expect(again.status, again.text).toBe(200);
      expect(again.json).toEqual(first.json);
    }
    expect(await sessionRow(seat.id)).toEqual(row);
    expect(await history(seat.id)).toEqual(['ended:ended_by_operator']);
  });

  it('rule-11 a wrong version of an open session: stale_version, and it stays', async () => {
    const seat = await seated();
    for (const version of [2, 7]) {
      expect(outcome(await end(seat.pc, seat.id, version))).toEqual([409, 'stale_version']);
    }
    await lost(seat);
    expect(outcome(await end(seat.pc, seat.id, 1))).toEqual([409, 'stale_version']);
    expect((await sessionRow(seat.id))?.status).toBe('pending');
  });

  it('rule-11 a start time ahead of the clock does not refuse the end (P2-05 note)', async () => {
    const { pc } = await livePc();
    const member = await newMember(pc.branch.id);
    const row = await one(
      `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id, started_at)
       VALUES (uuidv7(), $1, $2, $3, 'pc', $4, now() + interval '1 hour') RETURNING id`,
      [pc.branch.id, pc.stationId, member.id, pc.bootId],
    );
    const id = row?.id as string;
    expect((await end(pc, id)).status).toBe(200);
    const after = await sessionRow(id);
    expect(after?.ended_at).toEqual(after?.started_at);
  });
});

// ------------------------------------------------------------------ lock and unlock

describe('lock and unlock change the seat state', () => {
  it('rule-01 lock survives a reconnect, a reboot, and unlock while offline does too', async () => {
    const seat = await seated();
    let from = seat.host.frames.length;
    const reply = await command(seat.pc, 'lock');
    expect(reply.status, reply.text).toBe(200);
    expect(reply.json).toMatchObject({ type: 'lock', status: 'applied' });
    expect(reply.json).not.toHaveProperty('expiresAt');
    await seat.host.wait('host.seat_state', from, (d) => d.staffLocked === true);
    // The session goes on, and the lock is state, not a one-off command.
    expect(seat.host.current()).toBe(seat.id);
    expect(seat.host.commands()).toEqual([]);
    await seat.host.drop();
    const again = await connect(seat.pc);
    expect(again.state()).toMatchObject({ staffLocked: true });
    expect(again.current()).toBe(seat.id);
    await again.drop();
    const fresh = await rebooted(seat.pc);
    const third = await connect(fresh);
    expect(third.state()).toMatchObject({ staffLocked: true });
    await third.drop();
    expect((await command(seat.pc, 'unlock')).json).toMatchObject({ status: 'applied' });
    const fourth = await connect(fresh);
    expect(fourth.state()).toMatchObject({ staffLocked: false });
    from = fourth.frames.length;
    expect((await command(seat.pc, 'lock')).status).toBe(200);
    await fourth.wait('host.seat_state', from, (d) => d.staffLocked === true);
  });

  it('rule-01 unlock never opens a PC without a session', async () => {
    const { pc, host } = await livePc();
    const from = host.frames.length;
    expect((await command(pc, 'lock')).status).toBe(200);
    await host.wait('host.seat_state', from, (d) => d.staffLocked === true);
    expect((await command(pc, 'unlock')).status).toBe(200);
    expect((await command(pc, 'unlock')).status).toBe(200);
    await host.wait('host.seat_state', from, (d) => d.staffLocked === false);
    await sleep(300);
    expect(host.seats().map(sessionIn)).toEqual(host.seats().map(() => undefined));
    expect(await sessionsAt(pc.stationId)).toEqual([]);
  });

  it('rule-01 a locked idle seat: who may sign in does not change its lock (observed)', async () => {
    const { pc, host } = await livePc();
    await command(pc, 'lock');
    const reply = await start(pc);
    console.log(`[P2-13 observed] staff sign-in on a locked seat: ${reply.status}`);
    await sleep(300);
    expect(host.state()).toMatchObject({ staffLocked: true });
  });

  it('rule-11 the station version after lock and unlock (observed)', async () => {
    const { pc } = await livePc();
    const before = await versionOf('stations', pc.stationId);
    await command(pc, 'lock');
    const locked = await versionOf('stations', pc.stationId);
    await command(pc, 'lock');
    const again = await versionOf('stations', pc.stationId);
    console.log(`[P2-13 observed] station version: ${before}, lock ${locked}, repeat ${again}`);
    expect(locked).toBeGreaterThanOrEqual(before);
  });
});

// ------------------------------------------------------------------ one-off commands

describe('message, restart and shut down', () => {
  it('rule-01 the life of a command is 30 s', () => {
    expect(COMMAND_LIFE_SECONDS).toBe(30);
  });

  it.each(['message', 'restart', 'shutdown'])(
    'rule-01 %s goes once to the connected PC with a 30 s life',
    async (type) => {
      const { pc, host } = await livePc();
      const text = 'Line one\nline two';
      const reply = await command(pc, type, type === 'message' ? { message: text } : {});
      const commandId = sent(reply);
      expect(reply.json).toMatchObject({ type, status: 'sent' });
      const frame = await host.wait('host.command');
      expect(frame.data).toMatchObject({ commandId, command: type });
      expect(frame.data.expiresInSeconds).toBeGreaterThan(0);
      expect(frame.data.expiresInSeconds).toBeLessThanOrEqual(30);
      if (type === 'message') expect(frame.data.message).toBe(text);
      else expect(frame.data).not.toHaveProperty('message');
      const row = await commandRow(commandId);
      expect(row).toMatchObject({ type, status: 'sent' });
      const life = (row?.expires_at as Date).getTime() - (row?.requested_at as Date).getTime();
      expect(life).toBeGreaterThan(29_000);
      expect(life).toBeLessThanOrEqual(30_000);
      await sleep(300);
      expect(host.commands()).toHaveLength(1);
    },
  );

  it.each(['message', 'restart', 'shutdown'])(
    'rule-11 %s to an offline PC: station_offline, the session stays, and nothing comes later',
    async (type) => {
      const seat = await seated();
      await seat.host.drop();
      const more = type === 'message' ? { message: 'hello' } : {};
      expect(outcome(await command(seat.pc, type, more))).toEqual([409, 'station_offline']);
      expect((await sessionRow(seat.id))?.status).toBe('active');
      const host = await connect(seat.pc);
      await sleep(700);
      expect(host.commands()).toEqual([]);
    },
  );

  it('rule-11 a command sent is never sent again to a later connection', async () => {
    const { pc, host } = await livePc();
    sent(await command(pc, 'message', { message: 'once' }));
    await host.wait('host.command');
    await host.drop();
    const again = await connect(pc);
    await again.drop();
    const fresh = await connect(await rebooted(pc));
    await sleep(700);
    expect(again.commands()).toEqual([]);
    expect(fresh.commands()).toEqual([]);
  });

  it.each(['same boot id', 'new boot id'])(
    'rule-11 the PC reconnects (%s) between commit and send: the later connection gets nothing',
    async (boot) => {
      const { pc, host } = await livePc();
      const sockets = api.app.get(HostSockets);
      const socketId = api.app.get(LiveHosts).current(pc.id)?.socketId;
      const original = sockets.sendCommand.bind(sockets);
      const held: Parameters<HostSockets['sendCommand']>[] = [];
      const spy = vi.spyOn(sockets, 'sendCommand').mockImplementation((...args) => {
        held.push(args);
        return false;
      });
      const reply = await command(pc, 'message', { message: 'late' });
      expect(held).toHaveLength(1);
      // Bound to the socket that was there when staff asked, not to "the PC".
      expect(held[0]?.[1]).toBe(socketId);
      spy.mockRestore();
      await host.drop();
      const next = await connect(boot === 'new boot id' ? await rebooted(pc) : pc);
      expect(original(...(held[0] as Parameters<HostSockets['sendCommand']>))).toBe(false);
      await sleep(700);
      expect(next.commands()).toEqual([]);
      console.log(`[P2-13 observed] not handed to the socket: ${reply.status} ${reply.text}`);
      const row = (await commandsAt(pc.stationId))[0];
      console.log(`[P2-13 observed] its row: ${row?.status as string}`);
      expect(row?.status).not.toBe('done');
    },
  );

  it.each([
    ['restart', 'operator_restart'],
    ['shutdown', 'operator_shutdown'],
  ])('rule-01 %s ends the session first (%s)', async (type, reason) => {
    const seat = await seated();
    const sockets = api.app.get(HostSockets);
    const original = sockets.sendCommand.bind(sockets);
    let atSend: Promise<Data | undefined> | undefined;
    vi.spyOn(sockets, 'sendCommand').mockImplementation((...args) => {
      // A second connection sees only what is committed.
      atSend = sessionRow(seat.id);
      return original(...args);
    });
    const from = seat.host.frames.length;
    sent(await command(seat.pc, type));
    await seat.host.wait('host.command', from);
    await seat.host.wait('host.seat_state', from, (d) => d.session === undefined);
    expect(await atSend).toMatchObject(ended(reason));
    expect(await sessionRow(seat.id)).toMatchObject(ended(reason));
    expect(await history(seat.id)).toEqual([`ended:${reason}`]);
  });

  it('rule-01 a message ends nothing', async () => {
    const seat = await seated();
    sent(await command(seat.pc, 'message', { message: 'hello' }));
    expect((await sessionRow(seat.id))?.status).toBe('active');
  });

  it('rule-01 wake: station_has_no_pc without a PC, wake_unavailable without a helper', async () => {
    const { pc } = await livePc();
    const bare = await bareStation(pc.branch.id);
    expect(outcome(await post(commandPath(pc.branch.id, bare), { type: 'wake' }))).toEqual([
      409,
      'station_has_no_pc',
    ]);
    expect(outcome(await command(pc, 'wake'))).toEqual([409, 'wake_unavailable']);
  });

  it.each([
    ['NUL', 0x00],
    ['tab', 0x09],
    ['carriage return', 0x0d],
    ['DEL', 0x7f],
    ['C1', 0x85],
    ['U+061C', 0x061c],
    ['U+200E', 0x200e],
    ['U+200F', 0x200f],
    ['U+202E', 0x202e],
    ['U+2066', 0x2066],
    ['U+2069', 0x2069],
  ])('rule-10 a message with %s is invalid_value and nothing is sent', async (_name, code) => {
    const { pc, host } = await livePc();
    const reply = await command(pc, 'message', { message: `a${String.fromCharCode(code)}b` });
    expect([400, 422], reply.text).toContain(reply.status);
    expect(reply.text).toContain('invalid_value');
    expect(await commandsAt(pc.stationId)).toEqual([]);
    expect(host.commands()).toEqual([]);
  });

  it('rule-10 message is 1 to 300 characters, required for message and refused otherwise', async () => {
    const { pc, host } = await livePc();
    for (const body of [
      { type: 'message' },
      { type: 'message', message: '' },
      { type: 'message', message: 'x'.repeat(301) },
      { type: 'restart', message: 'x' },
      { type: 'lock', message: 'x' },
      { type: 'run' },
    ]) {
      const reply = await post(commandPath(pc.branch.id, pc.stationId), body);
      expect([400, 422], `${JSON.stringify(body)}: ${reply.text}`).toContain(reply.status);
    }
    expect(await commandsAt(pc.stationId)).toEqual([]);
    sent(await command(pc, 'message', { message: 'x'.repeat(300) }));
    await host.wait('host.command');
  });
});

describe('what the PC reports about a command', () => {
  const result = (commandId: string, what = 'done') => ({
    type: 'command_result',
    commandId,
    outcome: what,
  });

  it.each(['done', 'expired', 'duplicate', 'failed'])('rule-01 %s is recorded', async (what) => {
    const { pc, host } = await livePc();
    const id = sent(await command(pc, 'message', { message: 'hello' }));
    host.send(result(id, what));
    await vi.waitFor(async () => expect((await commandRow(id))?.status).toBe(what));
    expect((await commandRow(id))?.result_at).not.toBeNull();
  });

  it('rule-10 a PC reporting on another seat’s command changes nothing', async () => {
    const mine = await livePc();
    const near = await livePc(mine.pc.branch);
    const far = await livePc();
    const nearId = sent(await command(near.pc, 'message', { message: 'a' }));
    const farId = sent(await command(far.pc, 'message', { message: 'b' }));
    const before = [await commandRow(nearId), await commandRow(farId)];
    mine.host.send(result(nearId, 'failed'));
    mine.host.send(result(farId, 'failed'));
    mine.host.send(result(randomUUID()));
    await sleep(700);
    expect([await commandRow(nearId), await commandRow(farId)]).toEqual(before);
    expect(mine.host.closeCode).toBeUndefined();
  });

  it('rule-01 a report about a lock changes nothing', async () => {
    const { pc, host } = await livePc();
    const id = sent(await command(pc, 'lock'));
    host.send(result(id, 'failed'));
    await sleep(500);
    expect((await commandRow(id))?.status).toBe('applied');
    expect(host.closeCode).toBeUndefined();
  });

  it('rule-10 a report over the rate limit is dropped, and the socket stays', async () => {
    const { pc, host } = await livePc();
    const id = sent(await command(pc, 'message', { message: 'hello' }));
    const spy = vi.spyOn(api.app.get(DeviceRate), 'take').mockReturnValue(false);
    host.send(result(id));
    await sleep(500);
    spy.mockRestore();
    expect(host.closeCode).toBeUndefined();
    console.log(
      `[P2-13 observed] over the rate limit: ${(await commandRow(id))?.status as string}`,
    );
  });
});

// ------------------------------------------------------------------ maintenance

describe('maintenance', () => {
  it('rule-01 an idle seat: the PC is told, nobody can sign in, and back again', async () => {
    const { pc, host } = await livePc();
    let from = host.frames.length;
    const on = await service(pc, 'maintenance');
    expect(on.status, on.text).toBe(200);
    expect(on.json).toMatchObject({ serviceState: 'maintenance' });
    await host.wait('host.seat_state', from, (d) => d.maintenance === true);
    expect(outcome(await client(pc, '/client/guest'))).toEqual([409, 'station_unavailable']);
    expect(outcome(await start(pc))).toEqual([409, 'station_unavailable']);
    from = host.frames.length;
    expect((await service(pc, 'in_service')).status).toBe(200);
    await host.wait('host.seat_state', from, (d) => d.maintenance === false);
    created(await start(pc));
  });

  it('rule-01 is refused while someone is signed in, active or pending: station_in_use', async () => {
    const seat = await seated();
    expect(outcome(await service(seat.pc, 'maintenance'))).toEqual([409, 'station_in_use']);
    await lost(seat);
    expect(outcome(await service(seat.pc, 'maintenance'))).toEqual([409, 'station_in_use']);
    expect((await stationRow(seat.pc.stationId))?.service_state).toBe('in_service');
    expect((await sessionRow(seat.id))?.status).toBe('pending');
  });

  it('rule-11 a stale version: stale_version, also for two edits of one version', async () => {
    const { pc } = await livePc();
    const version = await versionOf('stations', pc.stationId);
    const both = await Promise.all([
      service(pc, 'maintenance', version),
      service(pc, 'maintenance', version),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(outcome(await service(pc, 'in_service', version))).toEqual([409, 'stale_version']);
    expect((await stationRow(pc.stationId))?.service_state).toBe('maintenance');
  });

  it('rule-10 only in_service and maintenance can be set', async () => {
    const { pc } = await livePc();
    const reply = await service(pc, 'out_of_order');
    expect([400, 422], reply.text).toContain(reply.status);
  });

  it.each(['staff', 'PC'])(
    'rule-11 maintenance against a %s sign-in, both orders: never both',
    async (who) => {
      for (const order of ['maintenance first', 'sign-in first']) {
        const { pc } = await livePc();
        const version = await versionOf('stations', pc.stationId);
        const off = () => service(pc, 'maintenance', version);
        const on = () => (who === 'staff' ? start(pc) : client(pc, '/client/guest'));
        const first = order === 'maintenance first';
        const run = await race('stations', pc.stationId, first ? off : on, first ? on : off);
        expect(run.waited, 'both queued behind the station row').toEqual([true, true]);
        const [maintenance, signIn] = first ? [run.a, run.b] : [run.b, run.a];
        const state = (await stationRow(pc.stationId))?.service_state;
        const open = await openAt(pc.stationId);
        expect(
          state === 'maintenance' && open.length > 0,
          `${order}: ${maintenance.text} ${signIn.text}`,
        ).toBe(false);
        if (first) {
          expect(maintenance.status, maintenance.text).toBe(200);
          expect(outcome(signIn)).toEqual([409, 'station_unavailable']);
        } else {
          expect(signIn.status, signIn.text).toBeLessThan(300);
          expect(outcome(maintenance)).toEqual([409, 'station_in_use']);
        }
      }
    },
  );
});

// ------------------------------------------------------------------ races of a staff sign-in

describe('a staff sign-in checks the member again under a lock', () => {
  it.each([['disabled', `UPDATE customers SET status = 'disabled' WHERE id = $1`]])(
    'rule-11 %s while the start waits for the customer row: nothing starts',
    async (_w, sql) => {
      const { pc } = await livePc();
      const member = await newMember(pc.branch.id);
      const run = await holding('customers', member.id, async (exec) => {
        const reply = startMember(pc, member);
        const waited = await queued(1, reply);
        await exec(sql, [member.id]);
        return { reply, waited };
      });
      const reply = await run.reply;
      expect(run.waited, `the start waits for the customer row: ${reply.text}`).toBe(true);
      expect(outcome(reply)).toEqual([409, 'member_disabled']);
      expect(await sessionsOf(member.id)).toEqual([]);
    },
  );

  for (const [what, act, reason] of [
    ['a disable', disable, 'member_disabled'],
    ['a password reset', resetPassword, 'password_reset'],
  ] as const) {
    it(`rule-11 ${what}, sign-in first: the session it started is ended`, async () => {
      const { pc } = await livePc();
      const member = await newMember(pc.branch.id);
      const run = await race(
        'customers',
        member.id,
        () => startMember(pc, member),
        () => act(member),
      );
      expect(run.waited).toEqual([true, true]);
      const id = created(run.a);
      expect(run.b.status, run.b.text).toBe(200);
      expect(await sessionRow(id)).toMatchObject(ended(reason));
      expect(await openAt(pc.stationId)).toEqual([]);
    });

    it(`rule-11 ${what} first: no open session afterwards`, async () => {
      const { pc } = await livePc();
      const member = await newMember(pc.branch.id);
      const run = await race(
        'customers',
        member.id,
        () => act(member),
        () => startMember(pc, member),
      );
      expect(run.waited).toEqual([true, true]);
      expect(run.a.status, run.a.text).toBe(200);
      if (reason === 'member_disabled') {
        expect(outcome(run.b)).toEqual([409, 'member_disabled']);
        expect(await sessionsOf(member.id)).toEqual([]);
      } else {
        // A reset does not disable: a sign-in by staff after it may stand.
        expect([201, 409], run.b.text).toContain(run.b.status);
      }
    });
  }

  it('rule-11 disable and sign-in at various moments leave no open session of a disabled member', async () => {
    for (const offset of [0, 3, 6, 10, 15, 25]) {
      const { pc, host } = await livePc();
      const member = await newMember(pc.branch.id);
      const version = await custVersion(member.id);
      const attempt = startMember(pc, member);
      await sleep(offset);
      const done = await post(`/customers/${member.id}/disable`, { version, reason: 'fake' });
      const reply = await attempt;
      expect(done.status, done.text).toBe(200);
      expect([201, 409], reply.text).toContain(reply.status);
      expect(await openAt(pc.stationId), `${offset} ms`).toEqual([]);
      host.socket.terminate();
    }
  });
});

describe('a staff sign-in against an authenticate of a new boot id', () => {
  async function beforeReboot() {
    const pc = await newPc();
    const fresh = await rebooted(pc);
    return { pc, fresh, host: await connect(pc), member: await newMember(pc.branch.id) };
  }

  async function nothingLeft(pc: Pc, next: Host, reply: ApiReply): Promise<void> {
    await next.wait('host.seat_state');
    await sleep(700);
    const open = await openAt(pc.stationId);
    expect(
      open.filter((s) => s.boot_id === pc.bootId),
      `sign-in answered ${reply.status} ${reply.text}`,
    ).toEqual([]);
    expect(next.current()).toBeUndefined();
  }

  it('rule-11 sign-in first: the new boot ends what it started', async () => {
    const { pc, fresh, host, member } = await beforeReboot();
    const run = await holding('customers', member.id, async () => {
      const reply = startMember(pc, member);
      const waited = await queued(1, reply);
      await host.drop();
      const next = await Host.open();
      next.send(authenticate(fresh));
      const behind = await queued(2, reply);
      return { reply, next, waited, behind };
    });
    const reply = await run.reply;
    expect(run.waited, `the sign-in waits for the customer row: ${reply.text}`).toBe(true);
    expect(run.behind, `the authenticate waits behind the sign-in: ${reply.text}`).toBe(true);
    await nothingLeft(pc, run.next, reply);
  });

  it('rule-11 authenticate first: the sign-in queued behind it leaves no session of the old boot', async () => {
    const { pc, fresh, host, member } = await beforeReboot();
    const run = await holding('devices', pc.id, async () => {
      await host.drop();
      const next = await Host.open();
      next.send(authenticate(fresh));
      await queued(1, next.wait('host.authenticated'));
      const reply = startMember(pc, member);
      const waited = await queued(2, reply);
      return { reply, next, waited };
    });
    const reply = await run.reply;
    await run.next.wait('host.seat_state');
    await sleep(700);
    // The sign-in may start on the new boot, never on the old one.
    expect(run.waited, `the sign-in locks the PC row: ${reply.text}`).toBe(true);
    for (const session of await sessionsAt(pc.stationId)) {
      expect(session.boot_id, reply.text).toBe(fresh.bootId);
    }
    console.log(`[P2-13 observed] sign-in behind a new boot: ${reply.status} ${reply.text}`);
  });

  it('rule-11 the socket goes while the sign-in waits for the PC row: station_offline', async () => {
    const { pc, host, member } = await beforeReboot();
    const run = await holding('devices', pc.id, async () => {
      const reply = startMember(pc, member);
      const waited = await queued(1, reply);
      await host.drop();
      return { reply, waited };
    });
    const reply = await run.reply;
    expect(run.waited, `the sign-in locks the PC row: ${reply.text}`).toBe(true);
    expect(outcome(reply)).toEqual([409, 'station_offline']);
    expect(await sessionsOf(member.id)).toEqual([]);
  });
});

async function noStraySession(...seats: Pc[]): Promise<void> {
  const open = await api.query(
    `SELECT s.boot_id, st.retired, d.id AS device_id, d.status
     FROM sessions s JOIN stations st ON st.id = s.station_id
     LEFT JOIN hosts h ON h.station_id = st.id LEFT JOIN devices d ON d.id = h.device_id
     WHERE s.status <> 'ended' AND st.id = ANY($1::uuid[])`,
    [seats.map((p) => p.stationId)],
  );
  for (const session of open) {
    expect(session).toMatchObject({ retired: false, status: 'active' });
    expect(session.device_id).toBe(seats.find((p) => p.bootId === session.boot_id)?.id);
  }
}

describe('a staff sign-in at the same moment as a block, a remove, a replace or a retire', () => {
  for (const action of ['block', 'remove'] as const) {
    it(`rule-11 ${action}, sign-in first: the session it started is ended`, async () => {
      const { pc } = await livePc();
      const member = await newMember(pc.branch.id);
      const run = await race(
        'customers',
        member.id,
        () => startMember(pc, member),
        () => deviceAct(pc, action),
      );
      expect(run.waited).toEqual([true, true]);
      expect(run.a.status, run.a.text).toBe(201);
      expect(run.b.status, run.b.text).toBe(200);
      expect(await openAt(pc.stationId)).toEqual([]);
    });

    it(`rule-11 ${action} first: the sign-in queued behind it starts nothing`, async () => {
      const { pc } = await livePc();
      const member = await newMember(pc.branch.id);
      const run = await race(
        'devices',
        pc.id,
        () => deviceAct(pc, action),
        () => startMember(pc, member),
      );
      expect(run.waited, `${run.a.text} ${run.b.text}`).toEqual([true, true]);
      expect(run.a.status, run.a.text).toBe(200);
      expect(run.b.status, run.b.text).toBeGreaterThanOrEqual(400);
      expect(run.b.status, run.b.text).toBeLessThan(500);
      expect(await sessionsOf(member.id)).toEqual([]);
    });
  }

  for (const at of ['old', 'spare'] as const) {
    for (const order of ['sign-in first', 'replace first'] as const) {
      it(`rule-11 replace with a sign-in at the ${at} PC, ${order}: no stray session`, async () => {
        const { pc: old } = await livePc();
        const { pc: spare } = await livePc(old.branch);
        const pc = at === 'old' ? old : spare;
        const member = await newMember(old.branch.id);
        const replace = () => deviceAct(spare, 'replace', { stationId: old.stationId });
        const signIn = () => startMember(pc, member);
        const first = order === 'sign-in first';
        const run = first
          ? await race('customers', member.id, signIn, replace)
          : await race('devices', pc.id, replace, signIn);
        const [reply, done] = first ? [run.a, run.b] : [run.b, run.a];
        expect(run.waited[0], `${reply.text} ${done.text}`).toBe(true);
        expect([201, 404, 409], reply.text).toContain(reply.status);
        expect([200, 409], done.text).toContain(done.status);
        if (first) expect(outcome(done)).toEqual([409, 'station_in_use']);
        else expect(done.status, done.text).toBe(200);
        await noStraySession(old, spare);
      });
    }
  }

  for (const [what, sql] of [
    ['retired', 'UPDATE stations SET retired = true WHERE id = $1'],
    ['without its PC', 'DELETE FROM hosts WHERE station_id = $1'],
    ['in maintenance', `UPDATE stations SET service_state = 'maintenance' WHERE id = $1`],
  ] as const) {
    it(`rule-11 the station is locked and read again: ${what} while the start waits`, async () => {
      const { pc } = await livePc();
      const member = await newMember(pc.branch.id);
      const run = await holding('stations', pc.stationId, async (exec) => {
        const reply = startMember(pc, member);
        const waited = await queued(1, reply);
        await exec(sql, [pc.stationId]);
        return { reply, waited };
      });
      const reply = await run.reply;
      expect(run.waited, `the start waits for the station row: ${reply.text}`).toBe(true);
      expect([404, 409], reply.text).toContain(reply.status);
      expect(await sessionsOf(member.id)).toEqual([]);
    });
  }

  it('rule-11 retire against a staff sign-in: refused, and the session stays', async () => {
    const { pc } = await livePc();
    const member = await newMember(pc.branch.id);
    const run = await race(
      'customers',
      member.id,
      () => startMember(pc, member),
      () => retire(pc.branch.id, pc.stationId),
    );
    expect(run.a.status, run.a.text).toBe(201);
    // A seat with a PC is not retired at all; the case where only the session is in the way is next.
    expect(outcome(run.b)).toEqual([409, 'station_has_pc']);
    expect((await stationRow(pc.stationId))?.retired).toBe(false);
  });

  it('rule-10 retiring a station with a session staff started is refused: station_in_use', async () => {
    const seat = await seated();
    // So that only the session stands in the way.
    await api.query('DELETE FROM hosts WHERE station_id = $1', [seat.pc.stationId]);
    expect(outcome(await retire(seat.pc.branch.id, seat.pc.stationId))).toEqual([
      409,
      'station_in_use',
    ]);
    expect((await stationRow(seat.pc.stationId))?.retired).toBe(false);
  });
});

// ------------------------------------------------------------------ races of a staff sign-out

describe('a staff sign-out at the same moment as something else that ends or resumes', () => {
  async function oneEnd(id: string, reasons: readonly string[]) {
    const ends = (await history(id)).filter((e) => e.startsWith('ended'));
    expect(ends).toHaveLength(1);
    expect(reasons.map((r) => `ended:${r}`)).toContain(ends[0]);
    expect((await history(id)).at(-1)).toBe(ends[0]);
  }

  async function overdue() {
    const seat = await seated();
    await lost(seat);
    await pass(140_000);
    await silentFor(seat.pc, 300);
    expect((await sessionRow(seat.id))?.status).toBe('pending');
    now += 10_000;
    return seat;
  }

  it.each(['staff first', 'the job first'])(
    'rule-11 sign-out against the lost-session job, %s: one end, one event',
    async (order) => {
      const seat = await overdue();
      const staff = () => end(seat.pc, seat.id, 2);
      const first = order === 'staff first';
      const run = first
        ? await race('sessions', seat.id, staff, round)
        : await race('sessions', seat.id, round, staff);
      // The job may leave a locked row for its next round (ADR 0024) instead of waiting for it.
      expect(run.waited[0], 'the first one queued behind the session row').toBe(true);
      if (!first) expect(run.waited[1], 'the sign-out queued behind the job').toBe(true);
      await round();
      const reply = (first ? run.a : run.b) as ApiReply;
      if (first) {
        expect(reply.status, reply.text).toBe(200);
        await oneEnd(seat.id, ['ended_by_operator']);
      } else {
        // Ended already: returned unchanged, whatever the version.
        expect(reply.status, reply.text).toBe(200);
        expect(reply.json?.endReason).toBe('connection_lost');
        await oneEnd(seat.id, ['connection_lost']);
      }
    },
  );

  it.each(['staff first', 'the resume first'])(
    'rule-11 sign-out against a resume, %s: ended once, never resumed after it',
    async (order) => {
      const seat = await seated();
      await lost(seat);
      const host = await Host.open();
      const resume = async () => {
        host.send(authenticate(seat.pc));
        await host.wait('host.seat_state');
      };
      const staff = () => end(seat.pc, seat.id, 2);
      const first = order === 'staff first';
      const run = first
        ? await race('sessions', seat.id, staff, resume)
        : await race('sessions', seat.id, resume, staff);
      expect(run.waited, 'both queued behind the session row').toEqual([true, true]);
      const reply = (first ? run.a : run.b) as ApiReply;
      if (first) {
        expect(reply.status, reply.text).toBe(200);
        await vi.waitFor(() => expect(host.current()).toBeUndefined());
        expect(host.seats().map(sessionIn)).not.toContain(seat.id);
        expect(await history(seat.id)).toEqual(['pending', 'ended:ended_by_operator']);
      } else {
        // The resume changed the version: staff read it again.
        expect(outcome(reply)).toEqual([409, 'stale_version']);
        expect((await end(seat.pc, seat.id, 3)).status).toBe(200);
        await vi.waitFor(() => expect(host.current()).toBeUndefined());
        expect(await history(seat.id)).toEqual(['pending', 'resumed', 'ended:ended_by_operator']);
      }
    },
  );

  it('rule-11 a resume, the job, a disable and a staff sign-out at once: one end, one event', async () => {
    for (let i = 0; i < 4; i += 1) {
      const { pc, host: old } = await livePc();
      const member = await newMember(pc.branch.id);
      const id = created(await startMember(pc, member));
      const seat = { pc, host: old, id };
      await lost(seat);
      await pass(140_000);
      await silentFor(pc, 300);
      now += 10_000;
      const version = await custVersion(member.id);
      const host = await Host.open();
      const all = await Promise.all([
        sleep(i * 4).then(() => host.send(authenticate(pc))),
        round(),
        post(`/customers/${member.id}/disable`, { version, reason: 'fake' }),
        end(pc, id, 2),
      ]);
      await host.wait('host.seat_state');
      await sleep(500);
      expect(all[2].status, all[2].text).toBe(200);
      expect([200, 409], all[3].text).toContain(all[3].status);
      await oneEnd(id, ['connection_lost', 'member_disabled', 'ended_by_operator']);
      expect(host.current()).toBeUndefined();
      host.socket.terminate();
    }
  }, 120_000);

  it.each(['restart', 'the PC’s sign-out'])(
    'rule-11 sign-out against %s at the same moment: one end',
    async (other) => {
      const seat = await seated();
      const run = await race(
        'sessions',
        seat.id,
        () => end(seat.pc, seat.id),
        () =>
          other === 'restart'
            ? command(seat.pc, 'restart')
            : client(seat.pc, '/client/logout', { sessionId: seat.id }),
      );
      expect(run.waited, 'both queued behind the session row').toEqual([true, true]);
      expect(run.a.status, run.a.text).toBe(200);
      expect(run.b.status, run.b.text).toBeLessThan(300);
      await oneEnd(seat.id, ['ended_by_operator']);
    },
  );
});

// ------------------------------------------------------------------ double submit

describe('a double submit with the same Idempotency-Key acts once', () => {
  const together = <T>(at: 'at once' | 'one after the other', act: () => Promise<T>) =>
    at === 'at once'
      ? Promise.all([act(), act()])
      : act().then(async (a) => [a, await act()] as const);

  const ORDERS = ['at once', 'one after the other'] as const;

  it.each(ORDERS)('rule-11 sign-in (%s): one session, one guest, one audit entry', async (at) => {
    const { pc } = await livePc();
    const staff = await operator(pc.branch.id);
    const as = { token: staff.token, key: randomUUID() };
    const guests = `SELECT count(*)::int AS n FROM customers WHERE kind = 'guest'`;
    const before = (await one(guests))?.n as number;
    const [a, b] = await together(at, () => start(pc, { kind: 'guest' }, as));
    const ok = [a, b].filter((r) => r.status === 201);
    expect(ok.length, `${a.text} ${b.text}`).toBeGreaterThanOrEqual(1);
    for (const r of [a, b]) expect([201, 409], r.text).toContain(r.status);
    if (ok.length === 2) expect(b.json).toEqual(a.json);
    if (at === 'one after the other') expect(ok).toHaveLength(2);
    expect(await sessionsAt(pc.stationId)).toHaveLength(1);
    expect((await one(guests))?.n).toBe(before + 1);
    expect(await auditBy(staff.id)).toHaveLength(1);
  });

  it.each(ORDERS)('rule-11 sign-out (%s): one end, one audit entry', async (at) => {
    const seat = await seated();
    const staff = await operator(seat.pc.branch.id);
    const as = { token: staff.token, key: randomUUID() };
    const [a, b] = await together(at, () => end(seat.pc, seat.id, 1, as));
    expect([a.status, b.status], `${a.text} ${b.text}`).toContain(200);
    expect(await history(seat.id)).toEqual(['ended:ended_by_operator']);
    expect(await auditBy(staff.id)).toHaveLength(1);
  });

  for (const [type, more] of [
    ['message', { message: 'once only' }],
    ['restart', {}],
    ['shutdown', {}],
    ['lock', {}],
  ] as const) {
    it.each(ORDERS)(`rule-11 ${type} (%s): one command, one audit entry`, async (at) => {
      const { pc, host } = await livePc();
      const staff = await operator(pc.branch.id);
      const as = { token: staff.token, key: randomUUID() };
      const [a, b] = await together(at, () => command(pc, type, more, as));
      expect([a.status, b.status], `${a.text} ${b.text}`).toContain(200);
      if (at === 'one after the other') {
        expect(b.status, b.text).toBe(200);
        expect(b.json?.commandId).toBe(a.json?.commandId);
      }
      await sleep(500);
      expect(host.commands()).toHaveLength(type === 'lock' ? 0 : 1);
      expect(await commandsAt(pc.stationId)).toHaveLength(1);
      expect(await auditBy(staff.id)).toHaveLength(1);
    });
  }

  it('rule-11 a replay after the PC reconnected sends nothing again', async () => {
    const { pc, host } = await livePc();
    const as = { key: randomUUID() };
    const first = sent(await command(pc, 'restart', {}, as));
    await host.drop();
    const next = await connect(await rebooted(pc));
    expect(sent(await command(pc, 'restart', {}, as))).toBe(first);
    await sleep(700);
    expect(next.commands()).toEqual([]);
  });

  it.each(ORDERS)('rule-11 maintenance (%s): one change, one audit entry', async (at) => {
    const { pc } = await livePc();
    const staff = await operator(pc.branch.id);
    const as = { token: staff.token, key: randomUUID() };
    const version = await versionOf('stations', pc.stationId);
    const [a, b] = await together(at, () => service(pc, 'maintenance', version, as));
    expect([a.status, b.status], `${a.text} ${b.text}`).toContain(200);
    if (at === 'one after the other') expect(b.status, b.text).toBe(200);
    expect(await versionOf('stations', pc.stationId)).toBe(version + 1);
    expect(await auditBy(staff.id)).toHaveLength(1);
  });

  it('rule-11 one key with another body is refused', async () => {
    const { pc, host } = await livePc();
    const as = { key: randomUUID() };
    sent(await command(pc, 'message', { message: 'first' }, as));
    const reply = await command(pc, 'shutdown', {}, as);
    expect([409, 422], reply.text).toContain(reply.status);
    await sleep(300);
    expect(host.commands()).toHaveLength(1);
  });

  it('rule-11 two different sign-ins of one seat at once: one session', async () => {
    const { pc } = await livePc();
    const all = await Promise.all(Array.from({ length: 8 }, () => start(pc)));
    expect(all.filter((r) => r.status === 201)).toHaveLength(1);
    for (const r of all.filter((x) => x.status !== 201)) {
      expect(outcome(r)).toEqual([409, 'station_in_use']);
    }
    expect(await openAt(pc.stationId)).toHaveLength(1);
  });
});

// ------------------------------------------------------------------ permissions and audit

describe('permissions are enforced per branch', () => {
  const OPS = [
    ['startSession', 'sessions.manage'],
    ['endSession', 'sessions.manage'],
    ['sendStationCommand', 'hosts.control'],
    ['setStationServiceState', 'hosts.control'],
  ] as const;

  async function target(op: (typeof OPS)[number][0]) {
    const { pc, host } = await livePc();
    const id = op === 'endSession' ? created(await start(pc)) : randomUUID();
    const version = await versionOf('stations', pc.stationId);
    const call = (branch: string, as: As, station = pc.stationId, session = id) => {
      if (op === 'startSession') return post(sessionsPath(branch, station), { kind: 'guest' }, as);
      if (op === 'endSession') return post(endPath(branch, session), { version: 1 }, as);
      if (op === 'sendStationCommand') {
        return post(commandPath(branch, station), { type: 'restart' }, as);
      }
      return post(statePath(branch, station), { version, serviceState: 'maintenance' }, as);
    };
    const state = async () => ({
      station: await stationRow(pc.stationId),
      sessions: await sessionsAt(pc.stationId),
      commands: await commandsAt(pc.stationId),
    });
    return { pc, host, call, state };
  }

  it.each(OPS)('rule-10 %s needs %s in that branch', async (op, permission) => {
    const { pc, host, call, state } = await target(op);
    const before = await state();
    const branch = pc.branch.id;
    const other = await api.createBranch();
    const lacking = await operator(
      branch,
      ALL.filter((p) => p !== permission),
    );
    const stranger = await operator(other);
    const mixed = await api.signedInOperator({
      assignments: [
        { permissions: ['hosts.view'], branchId: branch },
        { permissions: [permission], branchId: other },
      ],
    });
    expect((await call(branch, lacking)).status).toBe(403);
    // Holds the key, but not here: as another branch (ADR 0007), not 403.
    expect((await call(branch, mixed)).status).toBe(404);
    expect((await call(branch, stranger)).status).toBe(404);
    expect((await call(branch, { token: pc.token })).status).toBe(401);
    expect((await call(branch, { token: 'not-a-token' })).status).toBe(401);
    // The other branch's own path does not reach this seat or session.
    expect((await call(other, stranger)).status).toBe(404);
    expect(await state()).toEqual(before);
    await sleep(200);
    expect(host.commands()).toEqual([]);
    const allowed = await operator(branch, [permission]);
    const reply = await call(branch, allowed);
    expect([200, 201], reply.text).toContain(reply.status);
  });

  it.each(OPS)('rule-10 %s on a seat or session that does not exist: 404', async (op) => {
    const { pc, call } = await target(op);
    const reply = await call(pc.branch.id, {}, randomUUID(), randomUUID());
    expect(reply.status, reply.text).toBe(404);
  });

  it('rule-10 an archived branch: no sign-in, and what the other actions answer (observed)', async () => {
    const { pc, host } = await livePc();
    await host.drop();
    await api.query(`UPDATE branches SET status = 'archived' WHERE id = $1`, [pc.branch.id]);
    const answers = {
      start: await start(pc),
      lock: await command(pc, 'lock'),
      message: await command(pc, 'message', { message: 'x' }),
      maintenance: await service(pc, 'maintenance'),
    };
    for (const [name, r] of Object.entries(answers)) {
      console.log(`[P2-13 observed] archived branch ${name}: ${r.status} ${r.text}`);
      expect(r.status, `${name}: ${r.text}`).toBeLessThan(500);
    }
    expect(await sessionsAt(pc.stationId)).toEqual([]);
  });
});

describe('every action is audited with who and which PC', () => {
  it('rule-10 sign-in, sign-out, each command and maintenance leave a record', async () => {
    const { pc } = await livePc();
    const staff = await operator(pc.branch.id);
    const as = { token: staff.token };
    let count = 0;
    const audited = async (name: string, act: () => Promise<ApiReply>, sessionId?: string) => {
      const reply = await act();
      expect(reply.status, `${name}: ${reply.text}`).toBeLessThan(300);
      const rows = await auditBy(staff.id);
      expect(rows.length, `${name} is audited`).toBeGreaterThan(count);
      for (const row of rows.slice(count)) {
        expect(row.actor_type, name).toBe('operator');
        expect(row.branch_id, name).toBe(pc.branch.id);
        const text = JSON.stringify(row);
        expect(
          text.includes(pc.id) || text.includes(pc.stationId),
          `${name} names the PC or its seat (${sessionId ?? ''}): ${text}`,
        ).toBe(true);
      }
      count = rows.length;
      return reply;
    };
    const signIn = await audited('sign-in', () => start(pc, { kind: 'guest' }, as));
    const id = signIn.json?.id as string;
    await audited('lock', () => command(pc, 'lock', {}, as));
    await audited('unlock', () => command(pc, 'unlock', {}, as));
    await audited('message', () => command(pc, 'message', { message: 'hello' }, as));
    await audited('sign-out', () => end(pc, id, 1, as), id);
    await audited('maintenance', () => service(pc, 'maintenance', undefined, as));
    await audited('in service', () => service(pc, 'in_service', undefined, as));
    await audited('restart', () => command(pc, 'restart', {}, as));
    await audited('shutdown', () => command(pc, 'shutdown', {}, as));
  });

  it('rule-10 the text of a message is never in the audit log or the server log', async () => {
    const { pc, host } = await livePc();
    const marker = 'zq-secret-message-7731';
    const id = sent(await command(pc, 'message', { message: marker }));
    await host.wait('host.command');
    host.send({ type: 'command_result', commandId: id, outcome: 'done' });
    await vi.waitFor(async () => expect((await commandRow(id))?.status).toBe('done'));
    const found = await one(
      `SELECT count(*)::int AS n FROM audit_log t WHERE position($1 IN t::text) > 0`,
      [marker],
    );
    expect(found?.n).toBe(0);
    expect(api.capture.text.includes(marker)).toBe(false);
  });
});
