// Acceptance tests of P2-14 (live map API and events), written from the criteria in docs/PLAN.md,
// spec rules 1 and 10, the contract and ADR 0019 "Live map events", not from the builder's code.
// Every password here is made up.
//
// The harness runs the API only: NO WORKER runs in any test of this file. Real sockets on 127.0.0.1;
// every map answer and map event is checked against the contract. "Within 1 s" is measured with
// performance.now() from the moment the COMMIT (or the answer of the operation) returned to the
// moment the message reached the manager's socket. Lines starting with "[P2-14 observed]" record
// measurements.
//
// Not covered: real PCs and a pulled network cable (a paused TCP socket stands for it); a seat moved
// between stations (no operation in Phase 2); the 10 minutes of the duplicate flag in real time (the
// stored time is moved back instead).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOST_SOCKET_PATH, MANAGER_SOCKET_PATH } from '@club/contracts';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { LostSessions } from '../../src/modules/devices/index.js';
import { addressOf } from '../helpers.js';
import { ApiHarness, type SignedIn } from './api-harness.js';
import { rowsOf } from './sandbox.js';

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

function matches(file: string, def: string, value: unknown): void {
  const validate = ajv.getSchema(`${schemaIds[file]}#/$defs/${def}`) as ValidateFunction;
  expect(validate(value) ? [] : validate.errors, `${def}: ${JSON.stringify(value)}`).toEqual([]);
}

/** The schema allows more properties; the map must not carry anything the contract does not name. */
const STATION_KEYS = new Set([
  'stationId',
  'number',
  'name',
  'hostGroupId',
  'status',
  'staffLocked',
  'blocked',
  'duplicate',
  'session',
  'clientVersion',
  'version',
  'lockMode',
  'trialReleaseMinutes',
]);
const SESSION_KEYS = new Set([
  'id',
  'customerKind',
  'displayName',
  'status',
  'startedAt',
  'version',
]);

// ------------------------------------------------------------------ sockets

type Data = Record<string, unknown>;

interface Station extends Data {
  stationId: string;
  status: string;
  name: string;
  number: number;
  version: number;
  session?: Data;
}

interface Message {
  readonly id: string;
  readonly type: string;
  readonly branchId?: string;
  readonly occurredAt: string;
  readonly data: Data;
  /** performance.now() on arrival. */
  readonly at: number;
}

const managers: Manager[] = [];
/** Every map event of the run that does not match the contract. */
const violations: string[] = [];

class Manager {
  readonly messages: Message[] = [];
  closeCode: number | undefined;

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (raw) => {
      const at = performance.now();
      const body = JSON.parse((raw as Buffer).toString('utf8')) as Omit<Message, 'at'>;
      this.messages.push({ ...body, at });
      const def =
        body.type === 'station.updated'
          ? 'StationUpdatedEvent'
          : body.type === 'session.updated'
            ? 'SessionUpdatedEvent'
            : undefined;
      if (!def) return;
      const validate = ajv.getSchema(`${schemaIds.events}#/$defs/${def}`) as ValidateFunction;
      if (!validate(body))
        violations.push(`${JSON.stringify(validate.errors)} ${JSON.stringify(body)}`);
      if (body.type === 'station.updated') {
        const station = body.data.station as Data;
        for (const key of Object.keys(station)) {
          if (!STATION_KEYS.has(key)) violations.push(`unknown station key ${key}`);
        }
        for (const key of Object.keys((station.session as Data | undefined) ?? {})) {
          if (!SESSION_KEYS.has(key)) violations.push(`unknown session key ${key}`);
        }
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', (code) => (this.closeCode = code));
  }

  static async open(token: string): Promise<Manager> {
    const socket = new WebSocket(`ws://127.0.0.1:${addressOf(api.app).port}${MANAGER_SOCKET_PATH}`);
    const manager = new Manager(socket);
    managers.push(manager);
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    socket.send(JSON.stringify({ type: 'authenticate', accessToken: token }));
    await manager.wait((m) => m.type === 'connection.authenticated');
    return manager;
  }

  async subscribe(topics: string[]): Promise<Data> {
    const requestId = randomUUID();
    this.socket.send(JSON.stringify({ type: 'subscribe', requestId, topics }));
    return (await this.wait((m) => m.data?.requestId === requestId)).data;
  }

  mark(): number {
    return this.messages.length;
  }

  async wait(fits: (m: Message) => boolean, from = 0, ms = 5_000): Promise<Message> {
    const until = Date.now() + ms;
    for (;;) {
      const found = this.messages.slice(from).find(fits);
      if (found) return found;
      if (this.closeCode !== undefined) throw new Error(`manager socket closed ${this.closeCode}`);
      if (Date.now() > until) {
        throw new Error(`no such message: ${JSON.stringify(this.messages.slice(from))}`);
      }
      await sleep(5);
    }
  }

  station(
    stationId: string,
    from: number,
    fits: (s: Station, removed: boolean) => boolean = () => true,
    ms?: number,
  ): Promise<Message> {
    return this.wait(
      (m) =>
        m.type === 'station.updated' &&
        (m.data.station as Station).stationId === stationId &&
        fits(m.data.station as Station, m.data.removed as boolean),
      from,
      ms,
    );
  }

  session(sessionId: string, from: number, status: string): Promise<Message> {
    return this.wait(
      (m) =>
        m.type === 'session.updated' && m.data.sessionId === sessionId && m.data.status === status,
      from,
    );
  }

  events(from = 0): Message[] {
    return this.messages
      .slice(from)
      .filter((m) => m.type === 'station.updated' || m.type === 'session.updated');
  }
}

const stationOf = (m: Message) => m.data.station as Station;

const hosts: Host[] = [];

class Host {
  readonly frames: { type: string; data: Data }[] = [];
  closeCode: number | undefined;
  readonly closed: Promise<void>;

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (raw) =>
      this.frames.push(JSON.parse((raw as Buffer).toString('utf8')) as never),
    );
    socket.on('error', () => undefined);
    this.closed = new Promise((resolve) =>
      socket.once('close', (code) => {
        this.closeCode = code;
        resolve();
      }),
    );
  }

  static async open(pc: Pc, clientVersion = '1.0.0'): Promise<Host> {
    const socket = new WebSocket(`ws://127.0.0.1:${addressOf(api.app).port}${HOST_SOCKET_PATH}`);
    const host = new Host(socket);
    hosts.push(host);
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    host.send({ type: 'authenticate', accessToken: pc.token, bootId: pc.bootId, clientVersion });
    const until = Date.now() + 5_000;
    while (!host.frames.some((f) => f.type === 'host.seat_state')) {
      if (host.closeCode !== undefined || Date.now() > until) {
        throw new Error(`PC not accepted: ${host.closeCode} ${JSON.stringify(host.frames)}`);
      }
      await sleep(5);
    }
    return host;
  }

  send(message: unknown): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  async drop(): Promise<void> {
    this.socket.close();
    await this.closed;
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
  readonly displayName: string;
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
let staff: SignedIn;
let macs = 0;
let names = 0;
/** The lost-session job's monotonic clock. */
let now = 1_000_000;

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
  staff = await api.signedInOperator({ assignments: [{ permissions: ALL }] });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const manager of managers.splice(0)) manager.socket.terminate();
  for (const host of hosts.splice(0)) host.socket.terminate();
  await sleep(200);
  expect(violations).toEqual([]);
});

afterAll(async () => {
  await api?.close();
});

async function newBranch(): Promise<Branch> {
  const id = await api.createBranch();
  const reply = await api.request('POST', `/branches/${id}/setup-codes`, { token: staff.token });
  expect(reply.status, reply.text).toBe(201);
  return { id, key: (reply.json?.setupCode as string).split(':').pop() as string };
}

const tokenRequest = (mac: string, bootId: string, key: string) =>
  api.request('POST', '/devices/token', {
    body: { setupKey: key, macAddress: mac, bootId, clientVersion: '1.0.0' },
  });

async function deviceToken(mac: string, bootId: string, key: string): Promise<string> {
  const reply = await tokenRequest(mac, bootId, key);
  expect(reply.status, reply.text).toBe(200);
  return reply.json?.accessToken as string;
}

const nextMac = () => {
  const n = ++macs;
  return `02:14:00:00:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
};

async function hello(branch: Branch, mac: string) {
  const added = await api.request('POST', '/devices/hello', {
    body: { setupKey: branch.key, macAddress: mac, clientVersion: '1.0.0' },
  });
  expect(added.status, added.text).toBe(200);
  return {
    id: added.json?.deviceId as string,
    stationId: added.json?.stationId as string,
  };
}

async function newPc(at?: Branch): Promise<Pc> {
  const branch = at ?? (await newBranch());
  const mac = nextMac();
  const added = await hello(branch, mac);
  const bootId = randomUUID();
  return { ...added, mac, bootId, branch, token: await deviceToken(mac, bootId, branch.key) };
}

async function rebooted(pc: Pc): Promise<Pc> {
  const bootId = randomUUID();
  return { ...pc, bootId, token: await deviceToken(pc.mac, bootId, pc.branch.key) };
}

async function livePc(at?: Branch) {
  const pc = await newPc(at);
  return { pc, host: await Host.open(pc) };
}

/** A seat that never had a PC, written with SQL. */
async function bareStations(branchId: string, count: number): Promise<string[]> {
  const rows = await api.query(
    `INSERT INTO stations (id, branch_id, number, name)
     SELECT uuidv7(), $1, m.top + g, 'No PC ' || (m.top + g)
     FROM (SELECT coalesce(max(number), 0) AS top FROM stations WHERE branch_id = $1) m,
          generate_series(1, $2::int) g
     RETURNING id`,
    [branchId, count],
  );
  return rows.map((r) => r.id as string);
}

const bareStation = async (branchId: string) => (await bareStations(branchId, 1))[0] as string;

/** A manager subscribed to the maps of these branches. */
async function watching(branches: readonly Branch[], token = staff.token): Promise<Manager> {
  const manager = await Manager.open(token);
  const topics = branches.map((b) => `branch:${b.id}:map`);
  const answer = await manager.subscribe(topics);
  expect(answer).toMatchObject({ topics, refused: [] });
  return manager;
}

const post = (path: string, body: unknown) =>
  api.request('POST', path, { token: staff.token, body });

async function one(sql: string, values: unknown[] = []) {
  return (await api.query(sql, values))[0];
}

const versionOf = async (table: 'stations' | 'devices' | 'customers', id: string) =>
  (await one(`SELECT version FROM ${table} WHERE id = $1`, [id]))?.version as number;

async function patchStation(branchId: string, stationId: string, body: Data): Promise<void> {
  const reply = await api.request('PATCH', `/branches/${branchId}/stations/${stationId}`, {
    token: staff.token,
    body: { version: await versionOf('stations', stationId), ...body },
  });
  expect(reply.status, reply.text).toBe(200);
}

async function guest(pc: Pc): Promise<string> {
  const reply = await post(`/branches/${pc.branch.id}/stations/${pc.stationId}/sessions`, {
    kind: 'guest',
  });
  expect(reply.status, reply.text).toBe(201);
  return reply.json?.id as string;
}

async function newMember(homeBranchId: string): Promise<Member> {
  const username = `p14-member-${++names}`;
  const displayName = `Display ${username}`;
  const reply = await post('/customers', {
    username,
    displayName,
    temporaryPassword: TEMP,
    consent: true,
    homeBranchId,
  });
  expect(reply.status, reply.text).toBe(201);
  const id = reply.json?.id as string;
  await api.query('UPDATE customers SET must_change_password = false WHERE id = $1', [id]);
  return { id, username, displayName };
}

async function login(pc: Pc, member: Member): Promise<string> {
  const reply = await api.request('POST', '/client/login', {
    token: pc.token,
    body: { username: member.username, password: TEMP },
  });
  expect(reply.status, reply.text).toBe(200);
  return reply.json?.sessionId as string;
}

async function command(pc: Pc, type: string): Promise<void> {
  const reply = await post(`/branches/${pc.branch.id}/stations/${pc.stationId}/commands`, { type });
  expect(reply.status, reply.text).toBe(200);
}

async function deviceAct(pc: Pc, action: string, extra: Data = {}): Promise<void> {
  const reply = await post(`/branches/${pc.branch.id}/devices/${pc.id}/${action}`, {
    version: await versionOf('devices', pc.id),
    ...extra,
  });
  expect(reply.status, reply.text).toBe(200);
}

const getMap = (branchId: string, token: string | undefined = staff.token) =>
  api.request('GET', `/branches/${branchId}/live-map`, token === undefined ? {} : { token });

async function mapOf(branchId: string): Promise<{ serverTime: string; stations: Station[] }> {
  const reply = await getMap(branchId);
  expect(reply.status, reply.text).toBe(200);
  matches('play', 'LiveMap', reply.json);
  const map = reply.json as unknown as { serverTime: string; stations: Station[] };
  for (const station of map.stations) {
    for (const key of Object.keys(station)) expect(STATION_KEYS, key).toContain(key);
    for (const key of Object.keys(station.session ?? {})) expect(SESSION_KEYS, key).toContain(key);
  }
  return map;
}

async function seat(branchId: string, stationId: string): Promise<Station> {
  const station = (await mapOf(branchId)).stations.find((s) => s.stationId === stationId);
  expect(station, 'the seat is on the map').toBeDefined();
  return station as Station;
}

/**
 * Runs SQL in one transaction as the superuser; `committed` is taken when COMMIT returned. No
 * service of the API is involved.
 */
async function sqlCommit(...statements: [string, unknown[]?][]): Promise<number> {
  return api.sandbox.as(api.sandbox.superUrl(), async (c) => {
    await c.query('BEGIN');
    for (const [text, values] of statements) await rowsOf(c, text, values);
    await c.query('COMMIT');
    return performance.now();
  });
}

const latencies: { what: string; ms: number }[] = [];

function inTime(what: string, message: Message, from: number): void {
  const ms = Math.round(message.at - from);
  latencies.push({ what, ms });
  expect(ms, `${what} took ${ms} ms`).toBeLessThan(1_000);
}

/** Does `work`, then expects the event of the seat within 1 s of the moment `work` returned. */
async function soon(
  what: string,
  manager: Manager,
  stationId: string,
  work: () => Promise<unknown>,
  fits: (s: Station, removed: boolean) => boolean,
): Promise<Station> {
  const from = manager.mark();
  await work();
  const done = performance.now();
  const message = await manager.station(stationId, from, fits, 3_000);
  inTime(what, message, done);
  return stationOf(message);
}

const job = () => api.app.get(LostSessions);

/** The PC is lost and the job makes its session pending. */
async function makePending(pc: Pc, host: Host): Promise<void> {
  now += 60 * MINUTE;
  await job().runOnce();
  await host.drop();
  await sleep(1_100);
  await api.query(`UPDATE devices SET last_seen_at = now() - interval '45 seconds' WHERE id = $1`, [
    pc.id,
  ]);
  for (let i = 0; i < 3; i += 1) {
    now += 15_000;
    await job().runOnce();
  }
}

// ------------------------------------------------------------------ criterion 1: one call

describe('one call returns every station of the branch', () => {
  it('rule-01 returns each seat once, with status, user, start time and the server time, and no seat of another branch', async () => {
    const branch = await newBranch();
    const other = await newBranch();
    const { pc: idle } = await livePc(branch);
    const { pc: guestPc } = await livePc(branch);
    const { pc: memberPc } = await livePc(branch);
    const bare = await bareStation(branch.id);
    await bareStation(other.id);
    const guestId = await guest(guestPc);
    const member = await newMember(other.id);
    const memberId = await login(memberPc, member);

    const before = (await one('SELECT clock_timestamp() AS t'))?.t as Date;
    const map = await mapOf(branch.id);
    const after = (await one('SELECT clock_timestamp() AS t'))?.t as Date;

    expect(map.stations.map((s) => s.stationId).sort()).toEqual(
      [idle.stationId, guestPc.stationId, memberPc.stationId, bare].sort(),
    );
    const at = (id: string) => map.stations.find((s) => s.stationId === id) as Station;
    expect(at(idle.stationId)).toMatchObject({ status: 'idle', clientVersion: '1.0.0' });
    expect(at(idle.stationId).session).toBeUndefined();
    expect(at(bare)).toMatchObject({ status: 'offline' });
    for (const [stationId, sessionId, kind] of [
      [guestPc.stationId, guestId, 'guest'],
      [memberPc.stationId, memberId, 'member'],
    ] as const) {
      const row = await one('SELECT started_at, version FROM sessions WHERE id = $1', [sessionId]);
      expect(at(stationId).status).toBe('in_use');
      expect(at(stationId).session).toMatchObject({
        id: sessionId,
        customerKind: kind,
        status: 'active',
        version: row?.version,
      });
      expect(Date.parse(at(stationId).session?.startedAt as string)).toBe(
        (row?.started_at as Date).getTime(),
      );
    }
    expect(at(memberPc.stationId).session?.displayName).toBe(member.displayName);
    // The server's time, taken from the database clock (the API's injected clock stands still).
    expect(Date.parse(map.serverTime)).toBeGreaterThanOrEqual(before.getTime() - 5);
    expect(Date.parse(map.serverTime)).toBeLessThanOrEqual(after.getTime() + 5);
  });

  it('rule-01 returns an empty list for a branch without seats, and leaves out retired seats', async () => {
    const branch = await newBranch();
    expect((await mapOf(branch.id)).stations).toEqual([]);
    const [kept, retired] = await bareStations(branch.id, 2);
    const reply = await api.request(
      'DELETE',
      `/branches/${branch.id}/stations/${retired}?version=${await versionOf('stations', retired as string)}`,
      { token: staff.token },
    );
    expect(reply.status, reply.text).toBeLessThan(300);
    expect((await mapOf(branch.id)).stations.map((s) => s.stationId)).toEqual([kept]);
  });

  it('rule-01 runs the same number of queries for 1 seat as for 40 seats (no query per station)', async () => {
    const small = await newBranch();
    const big = await newBranch();
    const seats: { pc: Pc; host: Host }[] = [];
    for (const branch of [small, ...Array<Branch>(8).fill(big)]) {
      const seated = await livePc(branch);
      await guest(seated.pc);
      seats.push(seated);
    }
    await bareStations(big.id, 32);
    for (const { host } of seats) await host.drop();
    await sleep(1_500);

    const texts: string[] = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with `apply` below
    const real: (...a: never[]) => unknown = pg.Client.prototype.query;
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const first = args[0] as string | { text?: string };
      const text = typeof first === 'string' ? first : (first?.text ?? '');
      if (/\b(stations|hosts|devices|sessions|customers)\b/i.test(text)) texts.push(text);
      return real.apply(this, args as never[]);
    });
    const count = async (branch: Branch) => {
      await sleep(400);
      texts.length = 0;
      const reply = await getMap(branch.id);
      expect(reply.status, reply.text).toBe(200);
      return { queries: texts.length, seats: (reply.json?.stations as unknown[]).length };
    };
    const one_ = await count(small);
    const many = await count(big);
    // And the round that serves the events of every seat of the branch at once.
    const manager = await watching([small, big]);
    const round = async (branch: Branch, seatCount: number) => {
      await sleep(400);
      const from = manager.mark();
      texts.length = 0;
      await sqlCommit([
        `UPDATE stations SET name = name || ' x', version = version + 1 WHERE branch_id = $1`,
        [branch.id],
      ]);
      await vi.waitFor(() =>
        expect(manager.events(from).filter((m) => m.type === 'station.updated').length).toBe(
          seatCount,
        ),
      );
      // The test's own UPDATE goes through pg as well.
      return texts.filter((t) => !/^UPDATE stations SET name/.test(t)).length;
    };
    const smallRound = await round(small, 1);
    const bigRound = await round(big, 40);

    console.log(
      `[P2-14 observed] queries: GET ${one_.queries} (1 seat) / ${many.queries} (40 seats); ` +
        `event round ${smallRound} (1 seat) / ${bigRound} (40 seats)`,
    );
    expect(one_.seats).toBe(1);
    expect(many.seats).toBe(40);
    expect(one_.queries).toBeGreaterThan(0);
    expect(many.queries).toBe(one_.queries);
    expect(smallRound).toBeGreaterThan(0);
    // Sessions bring session.updated, so the big round may read more kinds of rows, never per seat.
    expect(bigRound).toBeLessThanOrEqual(smallRound + 1);
  });
});

describe('rule-10 the map needs hosts.view in the branch', () => {
  it('rule-10 refuses a call without a token', async () => {
    const branch = await newBranch();
    expect(
      (await api.request('GET', `/branches/${branch.id}/live-map`, { token: 'x' })).status,
    ).toBe(401);
    expect((await api.request('GET', `/branches/${branch.id}/live-map`)).status).toBe(401);
  });

  it('rule-10 refuses an operator with every other seat permission but not hosts.view (403)', async () => {
    const branch = await newBranch();
    await bareStation(branch.id);
    const lacking = await api.signedInOperator({
      assignments: [
        {
          permissions: [...ALL.filter((p) => p !== 'hosts.view'), 'branches.view'],
          branchId: branch.id,
        },
      ],
    });
    const reply = await getMap(branch.id, lacking.token);
    expect(reply.status, reply.text).toBe(403);
    expect(reply.text).not.toContain('stations');
  });

  it("rule-10 gives another branch's operator the same answer as for an unknown branch, and no seat", async () => {
    const branch = await newBranch();
    const other = await newBranch();
    await bareStation(branch.id);
    const stranger = await api.signedInOperator({
      assignments: [{ permissions: ALL, branchId: other.id }],
    });
    const reply = await getMap(branch.id, stranger.token);
    expect(reply.status, reply.text).toBe(404);
    expect(reply.text).not.toContain('No PC');
    expect((await getMap(randomUUID(), stranger.token)).status).toBe(404);
    expect((await getMap(randomUUID())).status).toBe(404);
    // The contract lists both 400 and 404 for this call; no criterion fixes which a bad id gets.
    const bad = await getMap('not-a-uuid');
    console.log(`[P2-14 observed] a branch id that is no UUID answers ${bad.status}`);
    expect([400, 404]).toContain(bad.status);
    expect(bad.text).not.toContain('stations');
  });

  it('rule-10 is enough to hold hosts.view alone in that branch', async () => {
    const branch = await newBranch();
    const viewer = await api.signedInOperator({
      assignments: [{ permissions: ['hosts.view'], branchId: branch.id }],
    });
    expect((await getMap(branch.id, viewer.token)).status).toBe(200);
  });
});

// ------------------------------------------------------------------ criterion 2: calculated

describe('status is calculated, not stored twice', () => {
  it('rule-01 goes offline and idle again with the connection, with no change of any stored seat row', async () => {
    const { pc, host } = await livePc();
    const manager = await watching([pc.branch]);
    const row = () =>
      one('SELECT xmin::text AS x, version FROM stations WHERE id = $1', [pc.stationId]);
    const before = await row();
    expect((await seat(pc.branch.id, pc.stationId)).status).toBe('idle');

    await soon(
      'socket closed to offline',
      manager,
      pc.stationId,
      () => host.drop(),
      (s) => s.status === 'offline',
    );
    expect((await seat(pc.branch.id, pc.stationId)).status).toBe('offline');
    await soon(
      'socket opened to idle',
      manager,
      pc.stationId,
      () => Host.open(pc),
      (s) => s.status === 'idle',
    );
    expect((await seat(pc.branch.id, pc.stationId)).status).toBe('idle');
    expect(await row()).toEqual(before);
  });

  it('rule-01 follows the contract precedence: out_of_order, maintenance, offline, connection_lost, in_use, locked, idle', async () => {
    const { pc, host } = await livePc();
    const id = pc.stationId;
    const set = (sql: string) =>
      sqlCommit([`UPDATE stations SET ${sql}, version = version + 1 WHERE id = $1`, [id]]);
    const status = async () => (await seat(pc.branch.id, id)).status;

    await command(pc, 'lock');
    expect(await status()).toBe('locked');
    await command(pc, 'unlock');
    expect(await status()).toBe('idle');
    const sessionId = await guest(pc);
    await set('staff_locked = true');
    expect(await status()).toBe('in_use');
    await set(`service_state = 'maintenance'`);
    expect(await status()).toBe('maintenance');
    await set(`service_state = 'out_of_order'`);
    expect(await status()).toBe('out_of_order');
    await set(`service_state = 'in_service', staff_locked = false`);
    await makePending(pc, host);
    expect((await seat(pc.branch.id, id)).session).toMatchObject({
      id: sessionId,
      status: 'pending',
    });
    expect(await status()).toBe('connection_lost');
    await set(`service_state = 'maintenance'`);
    expect(await status()).toBe('maintenance');

    const bare = await bareStation(pc.branch.id);
    await sqlCommit([
      `UPDATE stations SET staff_locked = true, version = version + 1 WHERE id = $1`,
      [bare],
    ]);
    expect((await seat(pc.branch.id, bare)).status).toBe('offline');
  });
});

// ------------------------------------------------------------------ criterion 3: the topic

describe('rule-10 topic branch:{id}:map needs hosts.view', () => {
  const unavailable = (topic: string) => ({
    topics: [],
    refused: [{ topic, code: 'topic_unavailable' }],
  });

  it('rule-10 refuses it without hosts.view, to another branch, and for an unknown branch, alike', async () => {
    const branch = await newBranch();
    const other = await newBranch();
    const lacking = await api.signedInOperator({
      assignments: [
        {
          permissions: [...ALL.filter((p) => p !== 'hosts.view'), 'branches.view'],
          branchId: branch.id,
        },
      ],
    });
    const stranger = await api.signedInOperator({
      assignments: [{ permissions: [...ALL, 'branches.view'], branchId: other.id }],
    });
    const topic = `branch:${branch.id}:map`;
    const unknown = `branch:${randomUUID()}:map`;
    const a = await Manager.open(lacking.token);
    expect(await a.subscribe([topic])).toMatchObject(unavailable(topic));
    const b = await Manager.open(stranger.token);
    expect(await b.subscribe([topic])).toMatchObject(unavailable(topic));
    expect(await b.subscribe([unknown])).toMatchObject(unavailable(unknown));

    const station = await bareStation(branch.id);
    const allowed = await watching([branch]);
    await sqlCommit([
      `UPDATE stations SET name = 'Secret', version = version + 1 WHERE id = $1`,
      [station],
    ]);
    await allowed.station(station, 0, (s) => s.name === 'Secret');
    await sleep(500);
    expect(a.events()).toEqual([]);
    expect(b.events()).toEqual([]);
  });

  it('rule-10 is open with hosts.view alone, and the branch topic does not carry the map', async () => {
    const branch = await newBranch();
    const station = await bareStation(branch.id);
    const viewer = await api.signedInOperator({
      assignments: [{ permissions: ['hosts.view'], branchId: branch.id }],
    });
    const mapOnly = await watching([branch], viewer.token);
    const both = await api.signedInOperator({
      assignments: [{ permissions: ['hosts.view', 'branches.view'], branchId: branch.id }],
    });
    const branchOnly = await Manager.open(both.token);
    expect(await branchOnly.subscribe([`branch:${branch.id}`])).toMatchObject({ refused: [] });

    const from = mapOnly.mark();
    await sqlCommit([
      `UPDATE stations SET name = 'Only map', version = version + 1 WHERE id = $1`,
      [station],
    ]);
    const message = await mapOnly.station(station, from, (s) => s.name === 'Only map');
    expect(message.branchId).toBe(branch.id);
    await sleep(500);
    expect(branchOnly.events()).toEqual([]);
  });

  it('rule-10 stops sending after the permission is taken away', async () => {
    const branch = await newBranch();
    const station = await bareStation(branch.id);
    const viewer = await api.signedInOperator({
      assignments: [{ permissions: ['hosts.view'], branchId: branch.id }],
    });
    const manager = await watching([branch], viewer.token);
    const from = manager.mark();
    await api.query('DELETE FROM operator_assignments WHERE operator_id = $1', [viewer.id]);
    const dropped = await manager.wait((m) => m.type === 'subscription.updated', from, 6_000);
    expect(dropped.data.topics).toEqual([]);
    const later = manager.mark();
    await sqlCommit([
      `UPDATE stations SET name = 'After', version = version + 1 WHERE id = $1`,
      [station],
    ]);
    await sleep(1_200);
    expect(manager.events(later)).toEqual([]);
    expect((await getMap(branch.id, viewer.token)).status).toBeGreaterThanOrEqual(403);
  }, 15_000);

  it("sends an event only to the seat's branch, also to an operator who watches both", async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const [inA, inB] = [await bareStation(a.id), await bareStation(b.id)];
    const watchA = await watching([a]);
    const watchB = await watching([b]);
    const both = await watching([a, b]);
    await sqlCommit(
      [`UPDATE stations SET name = 'In A', version = version + 1 WHERE id = $1`, [inA]],
      [`UPDATE stations SET name = 'In B', version = version + 1 WHERE id = $1`, [inB]],
    );
    expect((await both.station(inA, 0)).branchId).toBe(a.id);
    expect((await both.station(inB, 0)).branchId).toBe(b.id);
    await watchA.station(inA, 0);
    await watchB.station(inB, 0);
    await sleep(500);
    expect(watchA.events().map((m) => stationOf(m).stationId)).toEqual([inA]);
    expect(watchB.events().map((m) => stationOf(m).stationId)).toEqual([inB]);
  });
});

describe('a change reaches the map within 1 s of the commit, with no worker', () => {
  it('for a change of every row the map shows, written with SQL only', async () => {
    const { pc } = await livePc();
    const sessionId = await guest(pc);
    const member = await newMember(pc.branch.id);
    const { pc: memberPc } = await livePc(pc.branch);
    const memberSession = await login(memberPc, member);
    const manager = await watching([pc.branch]);
    await sleep(500);

    const measure = async (
      what: string,
      stationId: string,
      statement: [string, unknown[]],
      fits: (s: Station, removed: boolean) => boolean,
    ) => {
      await sleep(250);
      const from = manager.mark();
      const committed = await sqlCommit(statement);
      const message = await manager.station(stationId, from, fits, 3_000);
      inTime(what, message, committed);
      expect(message.branchId).toBe(pc.branch.id);
      return stationOf(message);
    };
    const station = (what: string, set: string, fits: (s: Station) => boolean) =>
      measure(
        what,
        pc.stationId,
        [`UPDATE stations SET ${set}, version = version + 1 WHERE id = $1`, [pc.stationId]],
        fits,
      );

    await station('name', `name = 'Renamed by SQL'`, (s) => s.name === 'Renamed by SQL');
    await station('number', 'number = 777', (s) => s.number === 777);
    await station('staff lock', 'staff_locked = true', (s) => s.staffLocked === true);
    await station('lock mode', `lock_mode = 'lock_off'`, (s) => s.lockMode === 'lock_off');
    await station('trial', 'trial_release_minutes = 7', (s) => s.trialReleaseMinutes === 7);
    await station(
      'maintenance',
      `service_state = 'maintenance'`,
      (s) => s.status === 'maintenance',
    );
    await measure(
      'device client version',
      pc.stationId,
      [`UPDATE devices SET client_version = '9.9.9' WHERE id = $1`, [pc.id]],
      (s) => s.clientVersion === '9.9.9',
    );
    await measure(
      'member display name',
      memberPc.stationId,
      [
        `UPDATE customers SET display_name = 'Other Name', version = version + 1 WHERE id = $1`,
        [member.id],
      ],
      (s) => s.session?.displayName === 'Other Name' && s.session.id === memberSession,
    );

    await sleep(250);
    const from = manager.mark();
    const committed = await sqlCommit([
      `UPDATE sessions SET status = 'pending', pending_since = now(), version = version + 1
       WHERE id = $1`,
      [sessionId],
    ]);
    const pending = await manager.session(sessionId, from, 'pending');
    inTime('session to pending', pending, committed);
    expect(pending.data.pendingSince).toBeDefined();

    const added = manager.mark();
    const newSeat = await sqlCommit([
      `INSERT INTO stations (id, branch_id, number, name) VALUES (uuidv7(), $1, 900, 'Inserted')`,
      [pc.branch.id],
    ]);
    const inserted = await manager.wait(
      (m) => m.type === 'station.updated' && stationOf(m).name === 'Inserted',
      added,
      3_000,
    );
    inTime('seat inserted', inserted, newSeat);
    expect(inserted.data.removed).toBe(false);
  });

  it('sends nothing for a rolled back change, a heartbeat or a last-seen time', async () => {
    const { pc, host } = await livePc();
    await guest(pc);
    const manager = await watching([pc.branch]);
    await sleep(500);
    const from = manager.mark();
    await api.sandbox.as(api.sandbox.superUrl(), async (c) => {
      await c.query('BEGIN');
      await c.query(`UPDATE stations SET name = 'Never', version = version + 1 WHERE id = $1`, [
        pc.stationId,
      ]);
      await c.query('ROLLBACK');
    });
    host.send({ type: 'heartbeat', bootId: pc.bootId, clientVersion: '1.0.0' });
    await vi.waitFor(() =>
      expect(host.frames.some((f) => f.type === 'connection.heartbeat')).toBe(true),
    );
    await api.query(`UPDATE devices SET last_seen_at = now() WHERE id = $1`, [pc.id]);
    await sleep(1_500);
    expect(manager.events(from)).toEqual([]);
  });

  it('for 200 seats changed in one commit, every one of them', async () => {
    const branch = await newBranch();
    await bareStations(branch.id, 200);
    const manager = await watching([branch]);
    await sleep(500);
    const from = manager.mark();
    const committed = await sqlCommit([
      `UPDATE stations SET name = 'Bulk ' || number, version = version + 1 WHERE branch_id = $1`,
      [branch.id],
    ]);
    const done = () => manager.events(from).filter((m) => stationOf(m).name.startsWith('Bulk '));
    await vi.waitFor(() => expect(done().length).toBe(200), { timeout: 3_000 });
    const last = done().at(-1) as Message;
    inTime('200 seats, last message', last, committed);
    expect(new Set(done().map((m) => stationOf(m).stationId)).size).toBe(200);
    expect(new Set(done().map((m) => m.id)).size).toBe(200);
  });

  it('never sends an older state after a newer one, and ends at the stored state', async () => {
    const branch = await newBranch();
    const station = await bareStation(branch.id);
    const manager = await watching([branch]);
    for (let i = 1; i <= 25; i += 1) {
      await sqlCommit([
        `UPDATE stations SET name = $2, version = version + 1 WHERE id = $1`,
        [station, `Step ${i}`],
      ]);
      if (i % 3 === 0) await mapOf(branch.id);
      await sleep(30);
    }
    await manager.station(station, 0, (s) => s.name === 'Step 25');
    await sleep(500);
    const seen = manager.events();
    const versions = seen.map((m) => stationOf(m).version);
    const times = seen.map((m) => Date.parse(m.occurredAt));
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(stationOf(seen.at(-1) as Message).name).toBe('Step 25');
    // Events and the map are stamped by one clock, so a client can compare them.
    const map = await mapOf(branch.id);
    expect(Date.parse(map.serverTime)).toBeGreaterThan(times.at(-1) as number);
  });
});

// ------------------------------------------------------------------ criterion 4: going offline

describe('a station going offline produces an event although the PC sends nothing', () => {
  it('rule-01 when its connection is cut without a close frame', async () => {
    const { pc, host } = await livePc();
    const manager = await watching([pc.branch]);
    const event = await soon(
      'connection cut to offline',
      manager,
      pc.stationId,
      () => Promise.resolve(host.socket.terminate()),
      (s) => s.status === 'offline',
    );
    expect(event.session).toBeUndefined();
  });

  it('rule-01 when a seated PC is lost: in_use until the session is pending, then connection_lost, and in_use after it returns', async () => {
    const { pc, host } = await livePc();
    const sessionId = await guest(pc);
    const manager = await watching([pc.branch]);
    const from = manager.mark();
    await makePending(pc, host);
    const lost = await manager.station(pc.stationId, from, (s) => s.status === 'connection_lost');
    expect(stationOf(lost).session).toMatchObject({ id: sessionId, status: 'pending' });
    expect((await manager.session(sessionId, from, 'pending')).branchId).toBe(pc.branch.id);
    const early = manager.events(from).filter((m) => m.type === 'station.updated');
    expect(stationOf(early[0] as Message).status).not.toBe('offline');

    const back = manager.mark();
    await Host.open(pc);
    const resumed = await manager.station(pc.stationId, back, (s) => s.status === 'in_use');
    expect(stationOf(resumed).session).toMatchObject({ id: sessionId, status: 'active' });
    await manager.session(sessionId, back, 'active');
  });

  it('rule-01 when the socket stays open but the PC falls silent (no commit at all)', async () => {
    const { pc, host } = await livePc();
    const manager = await watching([pc.branch]);
    await sleep(500);
    const from = manager.mark();
    // What the map shows of the stored rows (the server may still write a last-seen time).
    const rows = () =>
      one(
        `SELECT s.xmin::text AS s, d.status, d.client_version, d.duplicate_seen_at FROM stations s
         JOIN hosts h ON h.station_id = s.id JOIN devices d ON d.id = h.device_id
         WHERE s.id = $1`,
        [pc.stationId],
      );
    const transport = (host.socket as unknown as { _socket: Socket })._socket;
    // Like a pulled cable: the PC neither reads nor writes, and nothing is closed.
    transport.pause();
    const silent = performance.now();
    const before = await rows();
    const message = await manager.station(
      pc.stationId,
      from,
      (s) => s.status === 'offline',
      36_000,
    );
    const seconds = (message.at - silent) / 1000;
    console.log(`[P2-14 observed] silent PC shown offline after ${seconds.toFixed(1)} s`);
    expect(seconds).toBeGreaterThan(20);
    expect(seconds).toBeLessThan(33);
    expect(await rows()).toEqual(before);
    expect((await seat(pc.branch.id, pc.stationId)).status).toBe('offline');
    transport.resume();
  }, 50_000);
});

// ------------------------------------------------------------------ criterion 5: lock off, trial

describe('the map says when a seat has the lock off or a trial release', () => {
  it('rule-10 in the map and in an event, when set and when taken back, and also while offline', async () => {
    const { pc, host } = await livePc();
    const manager = await watching([pc.branch]);
    const plain = await seat(pc.branch.id, pc.stationId);
    expect(plain.lockMode).toBe('follow_image');
    expect(plain.trialReleaseMinutes).toBeUndefined();

    const change = (body: Data, fits: (s: Station) => boolean) =>
      soon(
        `PATCH ${JSON.stringify(body)}`,
        manager,
        pc.stationId,
        () => patchStation(pc.branch.id, pc.stationId, body),
        fits,
      );
    await change({ lockMode: 'lock_off' }, (s) => s.lockMode === 'lock_off');
    expect((await seat(pc.branch.id, pc.stationId)).lockMode).toBe('lock_off');
    await change({ trialReleaseMinutes: 5 }, (s) => s.trialReleaseMinutes === 5);
    expect((await seat(pc.branch.id, pc.stationId)).trialReleaseMinutes).toBe(5);
    await host.drop();
    expect(await seat(pc.branch.id, pc.stationId)).toMatchObject({
      status: 'offline',
      lockMode: 'lock_off',
      trialReleaseMinutes: 5,
    });
    await change({ trialReleaseMinutes: null }, (s) => s.trialReleaseMinutes === undefined);
    await change({ lockMode: 'follow_image' }, (s) => s.lockMode === 'follow_image');
    const back = await seat(pc.branch.id, pc.stationId);
    expect(back.trialReleaseMinutes).toBeUndefined();
    expect(back.lockMode).toBe('follow_image');
  });
});

// ------------------------------------------------------------------ criteria 6: session ends

/** The end is told as any other: the seat's new state and the session with its end reason. */
async function endsOnMap(
  what: string,
  pc: Pc,
  sessionId: string,
  reason: string,
  end: () => Promise<unknown>,
  status = 'idle',
): Promise<void> {
  const manager = await watching([pc.branch]);
  await sleep(300);
  const from = manager.mark();
  await end();
  const done = performance.now();
  const ended = await manager.session(sessionId, from, 'ended');
  if (ended.at > done) inTime(what, ended, done);
  expect(ended.branchId).toBe(pc.branch.id);
  expect(ended.data).toMatchObject({ stationId: pc.stationId, endReason: reason });
  const row = await one('SELECT ended_at, version, end_reason FROM sessions WHERE id = $1', [
    sessionId,
  ]);
  expect(row?.end_reason).toBe(reason);
  expect(ended.data.version).toBe(row?.version);
  expect(Date.parse(ended.data.endedAt as string)).toBe((row?.ended_at as Date).getTime());
  const station = await manager.station(
    pc.stationId,
    from,
    (s) => s.session === undefined && s.status === status,
  );
  expect(station.branchId).toBe(pc.branch.id);
}

describe('rule-11 a session ended for any reason sends its map events', () => {
  it('a start sends the seat and the session', async () => {
    const { pc } = await livePc();
    const manager = await watching([pc.branch]);
    let sessionId = '';
    await soon(
      'start by staff',
      manager,
      pc.stationId,
      async () => (sessionId = await guest(pc)),
      (s) => s.status === 'in_use',
    );
    const started = await manager.session(sessionId, 0, 'active');
    expect(started.data).toMatchObject({ stationId: pc.stationId, customerKind: 'guest' });
    expect(started.data.displayName).toBeDefined();
    expect(started.data.startedAt).toBeDefined();
  });

  it('staff sign-out', async () => {
    const { pc } = await livePc();
    const id = await guest(pc);
    await endsOnMap('staff sign-out', pc, id, 'ended_by_operator', async () => {
      const reply = await post(`/branches/${pc.branch.id}/sessions/${id}/end`, { version: 1 });
      expect(reply.status, reply.text).toBe(200);
    });
  });

  it('sign-out at the PC', async () => {
    const { pc } = await livePc();
    const member = await newMember(pc.branch.id);
    const id = await login(pc, member);
    await endsOnMap('PC sign-out', pc, id, 'signed_out', async () => {
      const reply = await api.request('POST', '/client/logout', {
        token: pc.token,
        body: { sessionId: id },
      });
      expect(reply.status, reply.text).toBeLessThan(300);
    });
  });

  it('member disabled, seated in a branch that is not the home branch', async () => {
    const home = await newBranch();
    const { pc } = await livePc();
    const member = await newMember(home.id);
    const id = await login(pc, member);
    const homeWatch = await watching([home]);
    await endsOnMap('member disabled', pc, id, 'member_disabled', async () => {
      const reply = await post(`/customers/${member.id}/disable`, {
        version: await versionOf('customers', member.id),
        reason: 'fake reason',
      });
      expect(reply.status, reply.text).toBe(200);
    });
    await sleep(500);
    expect(homeWatch.events()).toEqual([]);
  });

  it('password reset, seated in a branch that is not the home branch', async () => {
    const home = await newBranch();
    const { pc } = await livePc();
    const member = await newMember(home.id);
    const id = await login(pc, member);
    const homeWatch = await watching([home]);
    await endsOnMap('password reset', pc, id, 'password_reset', async () => {
      const reply = await post(`/customers/${member.id}/reset-password`, {
        version: await versionOf('customers', member.id),
        temporaryPassword: TEMP2,
      });
      expect(reply.status, reply.text).toBeLessThan(300);
    });
    await sleep(500);
    expect(homeWatch.events()).toEqual([]);
  });

  it('PC rebooted', async () => {
    const { pc, host } = await livePc();
    const id = await guest(pc);
    await endsOnMap('reboot', pc, id, 'pc_rebooted', async () => {
      host.socket.terminate();
      await Host.open(await rebooted(pc));
    });
  });

  it('restart command', async () => {
    const { pc } = await livePc();
    const id = await guest(pc);
    await endsOnMap('restart', pc, id, 'operator_restart', () => command(pc, 'restart'));
  });

  it('recovery code', async () => {
    const { pc, host } = await livePc();
    const id = await guest(pc);
    await endsOnMap('recovery code', pc, id, 'recovery_code_used', () =>
      Promise.resolve(host.send({ type: 'recovery_used', sessionId: id })),
    );
  });

  it('connection lost past the grace time', async () => {
    const { pc, host } = await livePc();
    const id = await guest(pc);
    await endsOnMap(
      'connection lost',
      pc,
      id,
      'connection_lost',
      async () => {
        await makePending(pc, host);
        await api.query(
          `UPDATE devices SET last_seen_at = now() - interval '1 hour' WHERE id = $1`,
          [pc.id],
        );
        // The default offline timeout is 3 minutes of the API being available.
        for (let i = 0; i < 16; i += 1) {
          now += 15_000;
          await job().runOnce();
        }
      },
      'offline',
    );
  });

  it('signed in elsewhere: both seats, each on its own branch', async () => {
    const { pc: old, host } = await livePc();
    const { pc } = await livePc();
    const member = await newMember(pc.branch.id);
    const first = await login(old, member);
    await makePending(old, host);
    const elsewhere = await watching([old.branch]);
    const here = await watching([pc.branch]);
    const second = await login(pc, member);
    const ended = await elsewhere.session(first, 0, 'ended');
    expect(ended.data.endReason).toBe('signed_in_elsewhere');
    expect(ended.branchId).toBe(old.branch.id);
    await elsewhere.station(old.stationId, 0, (s) => s.session === undefined);
    expect((await here.session(second, 0, 'active')).branchId).toBe(pc.branch.id);
    await sleep(500);
    expect(here.events().filter((m) => m.data.sessionId === first)).toEqual([]);
  });

  it('PC blocked, and PC allowed again', async () => {
    const { pc } = await livePc();
    const id = await guest(pc);
    await endsOnMap('block', pc, id, 'pc_blocked', () => deviceAct(pc, 'block'), 'offline');
    expect((await seat(pc.branch.id, pc.stationId)) as Data).toMatchObject({ blocked: true });
    const manager = await watching([pc.branch]);
    await soon(
      'allow',
      manager,
      pc.stationId,
      () => deviceAct(pc, 'allow'),
      (s) => s.blocked === false,
    );
  });

  it('PC removed: the session ends and the seat is told as the map then shows it', async () => {
    const { pc } = await livePc();
    const id = await guest(pc);
    const manager = await watching([pc.branch]);
    const from = manager.mark();
    await deviceAct(pc, 'remove');
    expect((await manager.session(id, from, 'ended')).data.endReason).toBe('pc_removed');
    await sleep(800);
    const last = manager
      .events(from)
      .filter((m) => m.type === 'station.updated' && stationOf(m).stationId === pc.stationId)
      .at(-1) as Message;
    expect(last).toBeDefined();
    const shown = (await mapOf(pc.branch.id)).stations.find((s) => s.stationId === pc.stationId);
    expect(last.data.removed).toBe(shown === undefined);
    if (shown) expect(stationOf(last)).toEqual(shown);
    console.log(
      `[P2-14 observed] after PC removal the seat has removed=${String(last.data.removed)}`,
    );
  });
});

// ------------------------------------------------------------------ criterion 7: station.updated

describe('station.updated is published for a seat that staff change', () => {
  it('rule-10 renamed and renumbered', async () => {
    const branch = await newBranch();
    const id = await bareStation(branch.id);
    const manager = await watching([branch]);
    await soon(
      'rename',
      manager,
      id,
      () => patchStation(branch.id, id, { name: 'Front row' }),
      (s, removed) => s.name === 'Front row' && !removed,
    );
    await soon(
      'renumber',
      manager,
      id,
      () => patchStation(branch.id, id, { number: 55 }),
      (s) => s.number === 55,
    );
  });

  it('rule-10 moved to another group and out of it', async () => {
    const branch = await newBranch();
    const id = await bareStation(branch.id);
    const group = async (name: string) => {
      const reply = await post(`/branches/${branch.id}/host-groups`, { name });
      expect(reply.status, reply.text).toBe(201);
      return reply.json?.id as string;
    };
    const [first, second] = [await group('VIP'), await group('Arena')];
    const manager = await watching([branch]);
    for (const hostGroupId of [first, second, null]) {
      const event = await soon(
        'move group',
        manager,
        id,
        () => patchStation(branch.id, id, { hostGroupId }),
        (s) => (s.hostGroupId ?? null) === hostGroupId,
      );
      expect((await seat(branch.id, id)).hostGroupId ?? null).toBe(event.hostGroupId ?? null);
    }
  });

  it('rule-10 retired, with removed: true', async () => {
    const branch = await newBranch();
    const id = await bareStation(branch.id);
    const manager = await watching([branch]);
    await soon(
      'retire',
      manager,
      id,
      async () => {
        const reply = await api.request(
          'DELETE',
          `/branches/${branch.id}/stations/${id}?version=${await versionOf('stations', id)}`,
          { token: staff.token },
        );
        expect(reply.status, reply.text).toBeLessThan(300);
      },
      (_s, removed) => removed,
    );
    expect((await mapOf(branch.id)).stations).toEqual([]);
  });

  it('rule-10 maintenance on and off, lock and unlock', async () => {
    const { pc } = await livePc();
    const manager = await watching([pc.branch]);
    const maintenance = async (serviceState: string) => {
      const reply = await post(`/branches/${pc.branch.id}/stations/${pc.stationId}/service-state`, {
        version: await versionOf('stations', pc.stationId),
        serviceState,
      });
      expect(reply.status, reply.text).toBe(200);
    };
    for (const [what, work, status] of [
      ['maintenance on', () => maintenance('maintenance'), 'maintenance'],
      ['maintenance off', () => maintenance('in_service'), 'idle'],
      ['lock', () => command(pc, 'lock'), 'locked'],
      ['unlock', () => command(pc, 'unlock'), 'idle'],
    ] as const) {
      await soon(what, manager, pc.stationId, work, (s) => s.status === status);
    }
  });

  it('a PC that adds itself appears on the map', async () => {
    const branch = await newBranch();
    const manager = await watching([branch]);
    const added = await hello(branch, nextMac());
    const done = performance.now();
    const event = await manager.station(added.stationId, 0, (_s, removed) => !removed);
    if (event.at > done) inTime('new PC', event, done);
    expect(stationOf(event).status).toBe('offline');
  });

  it('a replaced PC: both seats are told what the map then shows', async () => {
    const branch = await newBranch();
    const old = await newPc(branch);
    const fresh = await newPc(branch);
    await Host.open(fresh);
    const manager = await watching([branch]);
    await deviceAct(fresh, 'replace', { stationId: old.stationId });
    await sleep(800);
    const shown = (await mapOf(branch.id)).stations;
    for (const stationId of [old.stationId, fresh.stationId]) {
      const last = manager
        .events()
        .filter((m) => m.type === 'station.updated' && stationOf(m).stationId === stationId)
        .at(-1) as Message;
      expect(last, stationId).toBeDefined();
      const now_ = shown.find((s) => s.stationId === stationId);
      expect(last.data.removed).toBe(now_ === undefined);
      if (now_) expect(stationOf(last)).toEqual(now_);
    }
  });

  it('rule-11 a refused duplicate PC is flagged, and the flag goes by itself with no commit', async () => {
    const { pc } = await livePc();
    const manager = await watching([pc.branch]);
    await soon(
      'duplicate',
      manager,
      pc.stationId,
      async () => {
        const reply = await tokenRequest(pc.mac, randomUUID(), pc.branch.key);
        expect([reply.status, reply.json?.code]).toEqual([409, 'duplicate_device']);
      },
      (s) => s.duplicate === true,
    );
    // 10 minutes less 3 seconds old.
    await sleep(300);
    const from = manager.mark();
    await api.query(
      `UPDATE devices SET duplicate_seen_at = now() - interval '9 minutes 57 seconds' WHERE id = $1`,
      [pc.id],
    );
    // The update is a commit: an event that still says duplicate. Then nothing commits any more.
    await manager.station(pc.stationId, from, (s) => s.duplicate === true);
    // What the map shows of the device row (the server still writes a last-seen time).
    const rows = () =>
      one('SELECT status, client_version, duplicate_seen_at FROM devices WHERE id = $1', [pc.id]);
    const written = await rows();
    const gone = await manager.station(pc.stationId, from, (s) => s.duplicate === false, 6_000);
    const seen = (await one('SELECT duplicate_seen_at AS t FROM devices WHERE id = $1', [pc.id]))
      ?.t as Date;
    // By the database clock: at the end of the 10 minutes, not before and within a second after.
    const late = Date.parse(gone.occurredAt) - (seen.getTime() + 600_000);
    console.log(`[P2-14 observed] duplicate flag cleared ${late} ms after its 10 minutes`);
    expect(late).toBeGreaterThanOrEqual(-5);
    expect(late).toBeLessThan(1_000);
    expect(await rows()).toEqual(written);
    expect((await seat(pc.branch.id, pc.stationId)).duplicate).toBe(false);
  }, 15_000);
});

afterAll(() => {
  const worst = [...latencies].sort((a, b) => b.ms - a.ms).slice(0, 5);
  console.log(
    `[P2-14 observed] ${latencies.length} latency checks, worst: ${worst
      .map((l) => `${l.what} ${l.ms} ms`)
      .join('; ')}`,
  );
});
