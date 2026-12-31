// Acceptance tests of P2-39 (seat state and settings sent to the PC), criterion 4 of P2-38 (seat
// state never includes a session of another boot id) and the open part of P2-08 (host.config),
// written from the criteria, spec rules 1, 10 and 11, the contract and ADRs 0024 and 0027, not from
// the builder's code.
//
// Real sockets on 127.0.0.1, one address per socket. Every change is made through the API where
// Phase 2 has one. There is none yet for staff lock and maintenance (P2-13) or for signing in
// (P2-11, P2-13), so those states are written with SQL and only looked at on connect.
//
// Every frame any socket gets in any test is checked against the contract's schemas.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { HOST_SOCKET_CLOSE, HOST_SOCKET_PATH } from '@club/contracts';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { addressOf } from '../helpers.js';
import { ApiHarness, type SignedIn } from './api-harness.js';

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);
let eventsId = '';
for (const name of ['common', 'identity', 'places', 'play', 'events']) {
  const schema = JSON.parse(
    fs.readFileSync(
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

function matchesContract(frame: Frame): void {
  const def = SCHEMA_OF[frame.type];
  expect(def, `a PC got a message of type ${frame.type}`).toBeDefined();
  const validate = ajv.getSchema(`${eventsId}#/$defs/${def}`) as ValidateFunction;
  expect(validate(frame.body) ? [] : validate.errors, `${def}: ${frame.text}`).toEqual([]);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The limit of the criterion for a member disable and a password reset. */
const STAFF_END_MS = 1_000;
/** A revoked PC loses its connection within 5 s (P2-10). */
const CLOSE_MS = 5_000;
/** The criteria set no limit for the other pushes; this is only how long a test waits. */
const PUSH_MS = 5_000;

type Data = Record<string, unknown>;

interface Frame {
  readonly type: string;
  readonly data: Data;
  readonly body: unknown;
  readonly text: string;
  readonly at: number;
}

interface SeatSession {
  readonly sessionId: string;
  readonly customerKind: string;
  readonly displayName: string;
  readonly startedAt: string;
}

const sockets = new Set<WebSocket>();
const opened: Host[] = [];

class Host {
  readonly frames: Frame[] = [];
  closeCode: number | undefined;
  closedAt = 0;
  readonly closed: Promise<number>;

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (raw) => {
      const text = (raw as Buffer).toString('utf8');
      const body = JSON.parse(text) as { type: string; data: Data };
      this.frames.push({ type: body.type, data: body.data, body, text, at: Date.now() });
    });
    socket.on('error', () => undefined);
    this.closed = new Promise((resolve) =>
      socket.once('close', (code) => {
        this.closeCode = code;
        this.closedAt = Date.now();
        sockets.delete(socket);
        resolve(code);
      }),
    );
  }

  static open(): Promise<Host> {
    const socket = new WebSocket(`ws://127.0.0.1:${addressOf(api.app).port}${HOST_SOCKET_PATH}`, {
      headers: { 'x-forwarded-for': nextIp() },
    });
    const host = new Host(socket);
    sockets.add(socket);
    opened.push(host);
    return new Promise((resolve, reject) => {
      socket.once('open', () => resolve(host));
      socket.once('error', reject);
    });
  }

  send(message: unknown): void {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify(message), () => undefined);
  }

  /** The first frame of the type at or after `from` that fits. */
  async wait(
    type: string,
    from = 0,
    fits: (data: Data) => boolean = () => true,
    ms = PUSH_MS,
  ): Promise<Frame> {
    const until = Date.now() + ms;
    for (;;) {
      const found = this.frames.slice(from).find((f) => f.type === type && fits(f.data));
      if (found) return found;
      if (this.closeCode !== undefined) {
        throw new Error(`closed ${this.closeCode} before ${type}: ${this.log(from)}`);
      }
      if (Date.now() > until) throw new Error(`no such ${type} in ${ms} ms: ${this.log(from)}`);
      await sleep(10);
    }
  }

  log(from = 0): string {
    return `[${this.frames
      .slice(from)
      .map((f) => `${f.type} ${JSON.stringify(f.data)}`)
      .join(', ')}]`;
  }

  seat(from = 0, fits?: (data: Data) => boolean, ms?: number): Promise<Frame> {
    return this.wait('host.seat_state', from, fits, ms);
  }

  config(from = 0, fits?: (data: Data) => boolean, ms?: number): Promise<Frame> {
    return this.wait('host.config', from, fits, ms);
  }

  all(type: string, from = 0): Frame[] {
    return this.frames.slice(from).filter((f) => f.type === type);
  }

  last(type: string): Data | undefined {
    return this.all(type).at(-1)?.data;
  }

  async closeWithin(ms: number): Promise<number | 'open'> {
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      this.closed,
      new Promise<'open'>((resolve) => (timer = setTimeout(() => resolve('open'), ms))),
    ]);
    clearTimeout(timer);
    return result;
  }
}

const sessionOf = (data: Data | undefined) => data?.session as SeatSession | undefined;
const noSession = (data: Data) => data.session === undefined;

interface Branch {
  readonly id: string;
  readonly key: string;
  readonly codeId: string;
}

interface Pc {
  readonly id: string;
  readonly stationId: string;
  readonly mac: string;
  readonly bootId: string;
  readonly branch: Branch;
  token: string;
}

let api: ApiHarness;
let manager: SignedIn;
let macs = 0;
let addresses = 0;
let members = 0;

const nextIp = (): string => {
  const n = ++addresses;
  return `10.39.${n >> 8}.${n & 255}`;
};

async function setupKey(branchId: string): Promise<Branch> {
  const reply = await api.request('POST', `/branches/${branchId}/setup-codes`, {
    token: manager.token,
  });
  expect(reply.status, reply.text).toBe(201);
  const key = (reply.json?.setupCode as string).split(':').pop() as string;
  return { id: branchId, key, codeId: reply.json?.id as string };
}

const newBranch = async (): Promise<Branch> => setupKey(await api.createBranch());

const tokenReply = (mac: string, bootId: string, key: string) =>
  api.request('POST', '/devices/token', {
    body: { setupKey: key, macAddress: mac, bootId, clientVersion: '1.0.0' },
  });

async function token(mac: string, bootId: string, key: string): Promise<string> {
  const reply = await tokenReply(mac, bootId, key);
  expect(reply.status, reply.text).toBe(200);
  return reply.json?.accessToken as string;
}

async function newPc(at?: Branch): Promise<Pc> {
  const branch = at ?? (await newBranch());
  const n = ++macs;
  const mac = `02:39:00:00:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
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

/** The same PC after a new start of its client service. */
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
  return host;
}

/** Connected, and holding the first seat state and settings: what a change is compared with. */
async function seated(pc: Pc): Promise<Host> {
  const host = await connect(pc);
  await Promise.all([host.seat(), host.config()]);
  return host;
}

/** A new token and `authenticate` on the same socket, as a PC does every few minutes. */
async function renew(host: Host, pc: Pc): Promise<number> {
  pc.token = await token(pc.mac, pc.bootId, pc.branch.key);
  const from = host.frames.length;
  host.send(authenticate(pc));
  await host.wait('host.authenticated', from);
  return from;
}

interface Member {
  readonly id: string;
  readonly version: number;
  readonly displayName: string;
}

async function newMember(homeBranchId: string): Promise<Member> {
  const i = ++members;
  const reply = await api.request('POST', '/customers', {
    token: manager.token,
    body: {
      username: `seat-member-${i}`,
      displayName: `Seat Member ${i}`,
      temporaryPassword: 'fake-temp-pass-one',
      consent: true,
      homeBranchId,
    },
  });
  expect(reply.status, reply.text).toBe(201);
  return reply.json as unknown as Member;
}

async function newGuest(branchId: string, displayName = 'Guest 39'): Promise<Member> {
  const [row] = await api.query(
    `INSERT INTO customers (id, home_branch_id, kind, display_name)
     VALUES (uuidv7(), $1, 'guest', $2) RETURNING id`,
    [branchId, displayName],
  );
  return { id: row?.id as string, version: 1, displayName };
}

/** A session on the PC's seat, written as the sign-in of P2-11 would write it. */
async function sit(
  pc: Pc,
  customer: Member,
  { status = 'active', bootId = pc.bootId }: { status?: string; bootId?: string } = {},
): Promise<string> {
  const [row] = await api.query(
    `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id, status,
                           pending_since)
     VALUES (uuidv7(), $1, $2, $3, 'pc', $4, $5, CASE WHEN $5 = 'pending' THEN now() END)
     RETURNING id`,
    [pc.branch.id, pc.stationId, customer.id, bootId, status],
  );
  return row?.id as string;
}

async function sessionRow(id: string) {
  const [row] = await api.query('SELECT * FROM sessions WHERE id = $1', [id]);
  return row;
}

/** A PC with a signed-in member, connected, with the session in its seat state. */
async function withMember(status: 'active' | 'pending' = 'active') {
  const pc = await newPc();
  const member = await newMember(pc.branch.id);
  const session = await sit(pc, member, { status });
  const host = await connect(pc);
  const first = await host.seat();
  // Whether a pending session is in the seat state is left open here: see the report.
  if (status === 'active') expect(sessionOf(first.data)?.sessionId).toBe(session);
  return { pc, member, session, host };
}

const disable = (member: Member, as = manager) =>
  api.request('POST', `/customers/${member.id}/disable`, {
    token: as.token,
    body: { version: member.version, reason: 'fake reason' },
  });

const resetPassword = (member: Member, as = manager) =>
  api.request('POST', `/customers/${member.id}/reset-password`, {
    token: as.token,
    body: { version: member.version, temporaryPassword: 'fake-temp-pass-two' },
  });

const STAFF_ENDS = [
  ['disabling the member', disable, 'member_disabled'],
  ['resetting the password', resetPassword, 'password_reset'],
] as const;

async function versionOf(table: 'stations' | 'devices', id: string): Promise<number> {
  const [row] = await api.query(`SELECT version FROM ${table} WHERE id = $1`, [id]);
  return row?.version as number;
}

const stationPath = (pc: Pc) => `/branches/${pc.branch.id}/stations/${pc.stationId}`;

async function patchStation(pc: Pc, change: object, as = manager) {
  return api.request('PATCH', stationPath(pc), {
    token: as.token,
    body: { version: await versionOf('stations', pc.stationId), ...change },
  });
}

async function changeStation(pc: Pc, change: object): Promise<void> {
  const reply = await patchStation(pc, change);
  expect(reply.status, reply.text).toBe(200);
}

const settingsPath = (branch: Branch) => `/branches/${branch.id}/pc-settings`;

async function settingsVersion(branch: Branch): Promise<number> {
  const reply = await api.request('GET', settingsPath(branch), { token: manager.token });
  expect(reply.status, reply.text).toBe(200);
  return reply.json?.version as number;
}

async function patchSettings(branch: Branch, change: object, as = manager) {
  return api.request('PATCH', settingsPath(branch), {
    token: as.token,
    body: { version: await settingsVersion(branch), ...change },
  });
}

async function changeSettings(branch: Branch, change: object): Promise<void> {
  const reply = await patchSettings(branch, change);
  expect(reply.status, reply.text).toBe(200);
}

async function deviceAct(pc: Pc, action: string, extra: object = {}): Promise<void> {
  const reply = await api.request('POST', `/branches/${pc.branch.id}/devices/${pc.id}/${action}`, {
    token: manager.token,
    body: { version: await versionOf('devices', pc.id), ...extra },
  });
  expect(reply.status, reply.text).toBe(200);
}

async function stationFacts(pc: Pc) {
  const [row] = await api.query('SELECT number, name FROM stations WHERE id = $1', [pc.stationId]);
  return { stationId: pc.stationId, stationNumber: row?.number, stationName: row?.name };
}

beforeAll(async () => {
  api = await ApiHarness.start({
    authEnv: { TRUST_PROXY: '1' },
    pcConfig: { requestBurst: 100_000, maxNewPerBranch: 2_000 },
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

afterAll(async () => {
  await api?.close();
});

afterEach(() => {
  for (const socket of sockets) socket.terminate();
  sockets.clear();
  const all = opened.splice(0).flatMap((host) => host.frames);
  for (const frame of all) matchesContract(frame);
});

// ------------------------------------------------------------------ on connect

describe('the whole seat state and settings on connect', () => {
  it('rule-01 an idle PC gets a seat state without a session, not locked, not in maintenance', async () => {
    const pc = await newPc();
    const host = await connect(pc);
    const seat = await host.seat();
    expect(seat.data).toMatchObject({ staffLocked: false, maintenance: false });
    expect(seat.data).not.toHaveProperty('session');
    expect(host.frames[0]?.type, 'nothing comes before host.authenticated').toBe(
      'host.authenticated',
    );
    matchesContract(seat);
  });

  it('P2-08 host.config after authentication has the seat and the default branch settings', async () => {
    const pc = await newPc();
    const host = await connect(pc);
    const config = await host.config();
    expect(config.data).toEqual({
      ...(await stationFacts(pc)),
      lockMode: 'follow_image',
      guestSignInEnabled: true,
      offlineTimeoutSeconds: 180,
    });
    matchesContract(config);
  });

  it('P2-08 host.config on connect carries what was set while the PC was off', async () => {
    const pc = await newPc();
    await changeSettings(pc.branch, { guestSignInEnabled: false, offlineTimeoutSeconds: 300 });
    await changeStation(pc, {
      name: 'Stage Left',
      number: 42,
      lockMode: 'lock_off',
      trialReleaseMinutes: 15,
    });
    const host = await connect(pc);
    expect((await host.config()).data).toEqual({
      stationId: pc.stationId,
      stationNumber: 42,
      stationName: 'Stage Left',
      lockMode: 'lock_off',
      trialReleaseMinutes: 15,
      guestSignInEnabled: false,
      offlineTimeoutSeconds: 300,
    });
  });

  for (const kind of ['member', 'guest'] as const) {
    it(`rule-01 the seat state has the ${kind}'s open session with the server's start time`, async () => {
      const pc = await newPc();
      const customer =
        kind === 'member' ? await newMember(pc.branch.id) : await newGuest(pc.branch.id);
      const session = await sit(pc, customer);
      const host = await connect(pc);
      const found = sessionOf((await host.seat()).data);
      expect(found).toMatchObject({
        sessionId: session,
        customerKind: kind,
        displayName: customer.displayName,
      });
      const started = (await sessionRow(session))?.started_at as Date;
      expect(Math.abs(Date.parse(found!.startedAt) - started.getTime())).toBeLessThan(2);
    });
  }

  it("rule-01 serverTime is the database's time, also when the application clock is ahead", async () => {
    const pc = await newPc();
    const start = api.clock.now();
    try {
      api.clock.set(new Date(Date.now() + 300_000));
      const host = await connect(pc);
      const seat = await host.seat();
      const [row] = await api.query('SELECT now() AS now');
      const off = Math.abs(
        (row?.now as Date).getTime() - Date.parse(seat.data.serverTime as string),
      );
      expect(off).toBeLessThan(5_000);
    } finally {
      api.clock.set(start);
    }
  });

  it('rule-01 the seat state says when staff locked the seat or set it to maintenance (no API yet)', async () => {
    const pc = await newPc();
    await api.query(
      `UPDATE stations SET staff_locked = true, service_state = 'maintenance' WHERE id = $1`,
      [pc.stationId],
    );
    const host = await connect(pc);
    expect((await host.seat()).data).toMatchObject({ staffLocked: true, maintenance: true });
  });

  it('rule-01 a PC gets the state of its own seat only', async () => {
    const one = await newPc();
    const two = await newPc(one.branch);
    const session = await sit(one, await newGuest(one.branch.id, 'Only Seat One'));
    const a = await connect(one);
    const b = await connect(two);
    expect(sessionOf((await a.seat()).data)?.sessionId).toBe(session);
    expect((await b.seat()).data).not.toHaveProperty('session');
    expect((await b.config()).data.stationId).toBe(two.stationId);
    expect(b.frames.map((f) => f.text).join()).not.toContain('Only Seat One');
  });

  it('rule-11 a token renewal on the same socket is answered with state and settings again', async () => {
    const pc = await newPc();
    const session = await sit(pc, await newGuest(pc.branch.id));
    const host = await seated(pc);
    const from = await renew(host, pc);
    expect(sessionOf((await host.seat(from)).data)?.sessionId).toBe(session);
    expect((await host.config(from)).data.stationId).toBe(pc.stationId);
  });

  it('rule-10 a refused second socket gets no seat state and no settings', async () => {
    const pc = await newPc();
    await sit(pc, await newGuest(pc.branch.id));
    await seated(pc);
    const second = await Host.open();
    second.send(authenticate(pc));
    expect(await second.closeWithin(8_000)).toBe(HOST_SOCKET_CLOSE.duplicateDevice);
    expect(second.all('host.seat_state')).toEqual([]);
    expect(second.all('host.config')).toEqual([]);
  });
});

// ------------------------------------------------------------------ staff end a session

describe('staff end a session: the connected PC gets the new seat state within 1 s', () => {
  for (const [how, act, reason] of STAFF_ENDS) {
    for (const status of ['active', 'pending'] as const) {
      it(`rule-01 ${how} ends the ${status} session and locks the PC within 1 s of the commit`, async () => {
        const { member, session, host } = await withMember(status);
        const from = host.frames.length;
        const reply = await act(member);
        const answered = Date.now();
        expect(reply.status, reply.text).toBe(200);
        const seat = await host.seat(from, noSession);
        expect(seat.at - answered).toBeLessThan(STAFF_END_MS);
        expect(seat.data).toMatchObject({ staffLocked: false, maintenance: false });
        expect(await sessionRow(session)).toMatchObject({ status: 'ended', end_reason: reason });
        // Why it ended goes to the manager apps only (ADR 0027).
        expect(seat.text).not.toContain(reason);
        // And no later message brings the session back.
        await sleep(500);
        expect(sessionOf(host.last('host.seat_state'))).toBeUndefined();
      });
    }

    it(`rule-01 ${how} keeps the staff lock and maintenance in the new seat state`, async () => {
      const pc = await newPc();
      await api.query(
        `UPDATE stations SET staff_locked = true, service_state = 'maintenance' WHERE id = $1`,
        [pc.stationId],
      );
      const member = await newMember(pc.branch.id);
      await sit(pc, member);
      const host = await connect(pc);
      await host.seat();
      const from = host.frames.length;
      expect((await act(member)).status).toBe(200);
      expect((await host.seat(from, noSession)).data).toMatchObject({
        staffLocked: true,
        maintenance: true,
      });
    });

    it(`rule-10 ${how} by staff of another branch than the seat also reaches the PC`, async () => {
      const home = await api.createBranch();
      const pc = await newPc();
      const member = await newMember(home);
      await sit(pc, member);
      const host = await connect(pc);
      await host.seat();
      const staff = await api.signedInOperator({
        assignments: [{ permissions: ['customers.view', 'customers.manage'], branchId: home }],
      });
      const from = host.frames.length;
      const reply = await act(member, staff);
      const answered = Date.now();
      expect(reply.status, reply.text).toBe(200);
      expect((await host.seat(from, noSession)).at - answered).toBeLessThan(STAFF_END_MS);
    });

    it(`rule-10 ${how} without customers.manage is refused and the PC keeps the session`, async () => {
      const { pc, member, session, host } = await withMember();
      const viewer = await api.signedInOperator({
        assignments: [{ permissions: ['customers.view', 'hosts.view'], branchId: pc.branch.id }],
      });
      expect((await act(member, viewer)).status).toBe(403);
      await sleep(STAFF_END_MS);
      expect(sessionOf(host.last('host.seat_state'))?.sessionId).toBe(session);
    });

    it(`rule-11 ${how} while the PC is away is in the seat state when it returns`, async () => {
      const { pc, member, host } = await withMember();
      host.socket.close();
      await host.closed;
      expect((await act(member)).status).toBe(200);
      const back = await vi.waitFor(() => connect(pc), { timeout: 4_000, interval: 100 });
      expect((await back.seat()).data).not.toHaveProperty('session');
    });

    it(`rule-11 ${how} at the same moment as authenticate leaves the PC without the session`, async () => {
      for (let round = 0; round < 4; round += 1) {
        const pc = await newPc();
        const member = await newMember(pc.branch.id);
        await sit(pc, member);
        const host = await Host.open();
        const acting = act(member);
        await sleep(round * 15);
        host.send(authenticate(pc));
        expect((await acting).status).toBe(200);
        await host.seat(0, noSession);
        await sleep(500);
        expect(sessionOf(host.last('host.seat_state')), `round ${round}`).toBeUndefined();
      }
    });
  }

  it("rule-01 ending one member's session changes nothing on the neighbouring PC", async () => {
    const { pc, member, host } = await withMember();
    const neighbour = await newPc(pc.branch);
    const other = await sit(neighbour, await newGuest(pc.branch.id));
    const next = await seated(neighbour);
    const from = host.frames.length;
    expect((await disable(member)).status).toBe(200);
    await host.seat(from, noSession);
    await sleep(500);
    expect(sessionOf(next.last('host.seat_state'))?.sessionId).toBe(other);
  });
});

// ------------------------------------------------------------------ settings

describe('host.config is sent on every change (open part of P2-08)', () => {
  for (const change of [
    { guestSignInEnabled: false },
    { offlineTimeoutSeconds: 60 },
    { offlineTimeoutSeconds: 600 },
  ]) {
    it(`P2-08 a branch change of ${JSON.stringify(change)} reaches every PC of the branch, and no other`, async () => {
      const one = await newPc();
      const two = await newPc(one.branch);
      const away = await newPc();
      const [a, b, c] = [await seated(one), await seated(two), await seated(away)];
      const before = c.last('host.config');
      const marks = [a.frames.length, b.frames.length];
      await changeSettings(one.branch, change);
      const [key, value] = (Object.entries(change) as [string, unknown][])[0]!;
      for (const [host, pc, from] of [
        [a, one, marks[0]!],
        [b, two, marks[1]!],
      ] as const) {
        const config = await host.config(from, (d) => d[key] === value);
        expect(config.data).toEqual({
          ...(await stationFacts(pc)),
          lockMode: 'follow_image',
          guestSignInEnabled: true,
          offlineTimeoutSeconds: 180,
          ...change,
        });
      }
      await sleep(500);
      expect(c.last('host.config')).toEqual(before);
    });
  }

  it('P2-08 changing a setting back is sent too', async () => {
    const pc = await newPc();
    const host = await seated(pc);
    for (const enabled of [false, true, false]) {
      const from = host.frames.length;
      await changeSettings(pc.branch, { guestSignInEnabled: enabled });
      await host.config(from, (d) => d.guestSignInEnabled === enabled);
    }
  });

  it('P2-08 renaming and renumbering the seat sends the new host.config to that PC only', async () => {
    const pc = await newPc();
    const neighbour = await newPc(pc.branch);
    const host = await seated(pc);
    const next = await seated(neighbour);
    const before = next.last('host.config');
    const from = host.frames.length;
    await changeStation(pc, { name: 'Renamed Seat', number: 77 });
    const config = await host.config(from, (d) => d.stationName === 'Renamed Seat');
    expect(config.data).toMatchObject({ stationId: pc.stationId, stationNumber: 77 });
    await sleep(500);
    expect(next.last('host.config')).toEqual(before);
  });

  it('rule-10 the staff unlock code is never in any message to a PC', async () => {
    const pc = await newPc();
    const code = 'fake-staff-code-39';
    const host = await seated(pc);
    const reply = await api.request('PUT', `${settingsPath(pc.branch)}/staff-code`, {
      token: manager.token,
      body: { version: await settingsVersion(pc.branch), staffCode: code },
    });
    expect(reply.status, reply.text).toBe(200);
    const from = host.frames.length;
    await changeSettings(pc.branch, { offlineTimeoutSeconds: 200 });
    await host.config(from, (d) => d.offlineTimeoutSeconds === 200);
    const fresh = await seated(await rebootedAfter(host, pc));
    const text = [...host.frames, ...fresh.frames].map((f) => f.text).join();
    expect(text).not.toContain(code);
    expect(text).not.toMatch(/argon2|staffCode/i);
  });

  it('rule-10 a refused settings or seat change sends nothing new to the PC', async () => {
    const pc = await newPc();
    const host = await seated(pc);
    const before = host.last('host.config');
    const elsewhere = await api.createBranch();
    const lacking = await api.signedInOperator({
      assignments: [{ permissions: ['hosts.view', 'hosts.manage'], branchId: pc.branch.id }],
    });
    const stranger = await api.signedInOperator({
      assignments: [
        { permissions: ['hosts.view', 'hosts.manage', 'devices.manage'], branchId: elsewhere },
      ],
    });
    expect((await patchSettings(pc.branch, { guestSignInEnabled: false }, lacking)).status).toBe(
      403,
    );
    expect((await patchStation(pc, { lockMode: 'lock_off' }, lacking)).status).toBe(403);
    expect((await patchStation(pc, { trialReleaseMinutes: 5 }, lacking)).status).toBe(403);
    const foreign = await api.request('PATCH', settingsPath(pc.branch), {
      token: stranger.token,
      body: { version: await settingsVersion(pc.branch), guestSignInEnabled: false },
    });
    expect(foreign.status).toBe(404);
    expect((await patchStation(pc, { lockMode: 'lock_off' }, stranger)).status).toBe(404);
    await sleep(STAFF_END_MS);
    for (const config of host.all('host.config')) expect(config.data).toEqual(before);
  });

  it('rule-11 after quick changes one after another the PC ends with the latest settings', async () => {
    const pc = await newPc();
    const host = await seated(pc);
    for (const seconds of [200, 210, 220, 230, 240]) {
      await changeSettings(pc.branch, { offlineTimeoutSeconds: seconds });
    }
    await host.config(0, (d) => d.offlineTimeoutSeconds === 240);
    await sleep(700);
    expect(host.last('host.config')?.offlineTimeoutSeconds).toBe(240);
  });

  it('rule-11 a branch change and a seat change at the same moment both reach the PC', async () => {
    const pc = await newPc();
    const host = await seated(pc);
    for (let round = 0; round < 4; round += 1) {
      const seconds = 300 + round;
      const lockMode = round % 2 === 0 ? 'lock_on' : 'lock_off';
      await Promise.all([
        changeSettings(pc.branch, { offlineTimeoutSeconds: seconds }),
        changeStation(pc, { lockMode }),
      ]);
      await host.config(0, (d) => d.offlineTimeoutSeconds === seconds && d.lockMode === lockMode);
      await sleep(500);
      expect(host.last('host.config'), `round ${round}`).toMatchObject({
        offlineTimeoutSeconds: seconds,
        lockMode,
      });
    }
  });

  it('rule-11 a change at the same moment as authenticate is not lost', async () => {
    for (let round = 0; round < 4; round += 1) {
      const pc = await newPc();
      const host = await Host.open();
      const version = await settingsVersion(pc.branch);
      const changing = api.request('PATCH', settingsPath(pc.branch), {
        token: manager.token,
        body: { version, offlineTimeoutSeconds: 450 },
      });
      await sleep(round * 10);
      host.send(authenticate(pc));
      expect((await changing).status).toBe(200);
      await host.config(0, (d) => d.offlineTimeoutSeconds === 450);
      await sleep(500);
      expect(host.last('host.config')?.offlineTimeoutSeconds, `round ${round}`).toBe(450);
    }
  });
});

/** Closes the socket and gives the PC after a restart of its client service. */
async function rebootedAfter(host: Host, pc: Pc): Promise<Pc> {
  host.socket.close();
  await host.closed;
  return vi.waitFor(() => rebooted(pc), { timeout: 4_000, interval: 100 });
}

describe('a change of lockMode or of a trial release is pushed to the connected PC', () => {
  it('rule-10 every lockMode change is pushed', async () => {
    const pc = await newPc();
    const host = await seated(pc);
    for (const lockMode of ['lock_off', 'lock_on', 'follow_image', 'lock_off', 'follow_image']) {
      const from = host.frames.length;
      await changeStation(pc, { lockMode });
      await host.config(from, (d) => d.lockMode === lockMode);
    }
  });

  it('rule-10 starting, changing and ending a trial release is pushed', async () => {
    const pc = await newPc();
    const host = await seated(pc);
    for (const minutes of [1, 60, null]) {
      const from = host.frames.length;
      await changeStation(pc, { trialReleaseMinutes: minutes });
      const config = await host.config(
        from,
        (d) => d.trialReleaseMinutes === (minutes ?? undefined),
      );
      if (minutes === null) expect(config.data).not.toHaveProperty('trialReleaseMinutes');
      expect(config.data.lockMode).toBe('follow_image');
    }
  });

  it('rule-10 opening a seat does not unlock it by a session: the seat state stays without one', async () => {
    const pc = await newPc();
    const host = await seated(pc);
    const from = host.frames.length;
    await changeStation(pc, { lockMode: 'lock_off', trialReleaseMinutes: 30 });
    await host.config(from, (d) => d.lockMode === 'lock_off' && d.trialReleaseMinutes === 30);
    for (const seat of host.all('host.seat_state')) expect(seat.data).not.toHaveProperty('session');
  });
});

// ------------------------------------------------------------------ closing sockets

describe('blocking, removing, replacing and revoking close the sockets', () => {
  async function closed(host: Host, since: number): Promise<number | 'open'> {
    const code = await host.closeWithin(CLOSE_MS + 1_000);
    expect(code, 'the socket is closed').not.toBe('open');
    expect(host.closedAt - since).toBeLessThan(CLOSE_MS);
    return code;
  }

  for (const [action, code] of [
    ['block', 'device_blocked'],
    ['remove', 'device_removed'],
  ] as const) {
    it(`rule-10 ${action} closes the PC's socket with ${code}, and no other`, async () => {
      const gone = await newPc();
      const stays = await newPc(gone.branch);
      const host = await seated(gone);
      const other = await seated(stays);
      const since = Date.now();
      await deviceAct(gone, action);
      expect(await closed(host, since)).toBe(HOST_SOCKET_CLOSE.deviceRefused);
      expect(await other.closeWithin(500)).toBe('open');
    });
  }

  it('rule-10 replace closes the sockets of both PCs, and the new one comes back to the old seat', async () => {
    const old = await newPc();
    const spare = await newPc(old.branch);
    const bystander = await newPc(old.branch);
    const oldHost = await seated(old);
    const spareHost = await seated(spare);
    const other = await seated(bystander);
    const since = Date.now();
    await deviceAct(spare, 'replace', { stationId: old.stationId });
    await Promise.all([closed(oldHost, since), closed(spareHost, since)]);
    expect(await other.closeWithin(500)).toBe('open');

    const back = await connect({ ...spare, stationId: old.stationId });
    expect((await back.config()).data.stationId).toBe(old.stationId);
  });

  for (const seatOf of ['old', 'new'] as const) {
    it(`rule-11 a replace refused because the ${seatOf} PC's seat has a session closes no socket`, async () => {
      const old = await newPc();
      const spare = await newPc(old.branch);
      const session = await sit(seatOf === 'old' ? old : spare, await newGuest(old.branch.id));
      const oldHost = await seated(old);
      const spareHost = await seated(spare);
      const reply = await api.request(
        'POST',
        `/branches/${old.branch.id}/devices/${spare.id}/replace`,
        {
          token: manager.token,
          body: { version: await versionOf('devices', spare.id), stationId: old.stationId },
        },
      );
      expect([reply.status, reply.json?.code]).toEqual([409, 'station_in_use']);
      await sleep(1_500);
      expect([oldHost.closeCode, spareHost.closeCode]).toEqual([undefined, undefined]);
      const holder = seatOf === 'old' ? oldHost : spareHost;
      expect(sessionOf(holder.last('host.seat_state'))?.sessionId).toBe(session);
    });
  }

  it('rule-01 a PC that was blocked while signed in gets no session back once allowed', async () => {
    const pc = await newPc();
    const session = await sit(pc, await newGuest(pc.branch.id));
    const host = await seated(pc);
    const since = Date.now();
    await deviceAct(pc, 'block');
    await closed(host, since);
    await deviceAct(pc, 'allow');
    const back = await connect(pc);
    expect((await back.seat()).data).not.toHaveProperty('session');
    expect((await sessionRow(session))?.status).toBe('ended');
  });

  it('rule-10 revoking a setup key closes the sockets that use it, and no others', async () => {
    const one = await newPc();
    const two = await newPc(one.branch);
    const away = await newPc();
    const [a, b, c] = [await seated(one), await seated(two), await seated(away)];
    const since = Date.now();
    const revoked = await api.request(
      'POST',
      `/branches/${one.branch.id}/setup-codes/${one.branch.codeId}/revoke`,
      { token: manager.token },
    );
    expect(revoked.status, revoked.text).toBe(200);
    await Promise.all([closed(a, since), closed(b, since)]);
    expect(await c.closeWithin(500)).toBe('open');
  });

  it('rule-10 revoke and block by an operator without devices.manage, or of another branch, close nothing', async () => {
    const pc = await newPc();
    const host = await seated(pc);
    const lacking = await api.signedInOperator({
      assignments: [{ permissions: ['hosts.view', 'hosts.manage'], branchId: pc.branch.id }],
    });
    const stranger = await api.signedInOperator({
      assignments: [
        { permissions: ['devices.manage', 'hosts.view'], branchId: await api.createBranch() },
      ],
    });
    const base = `/branches/${pc.branch.id}`;
    const version = await versionOf('devices', pc.id);
    for (const [as, status] of [
      [lacking, 403],
      [stranger, 404],
    ] as const) {
      for (const [path, body] of [
        [`${base}/devices/${pc.id}/block`, { version }],
        [`${base}/devices/${pc.id}/remove`, { version }],
        [`${base}/devices/${pc.id}/replace`, { version, stationId: pc.stationId }],
        [`${base}/setup-codes/${pc.branch.codeId}/revoke`, undefined],
      ] as const) {
        const reply = await api.request('POST', path, {
          token: as.token,
          ...(body === undefined ? {} : { body }),
        });
        expect(reply.status, `${path} ${reply.text}`).toBe(status);
      }
    }
    expect(await host.closeWithin(1_500)).toBe('open');
  });

  describe('duplicate_device is decided from real sockets', () => {
    it('rule-11 a blocked and allowed PC is back at once with a new boot id', async () => {
      const pc = await newPc();
      const host = await seated(pc);
      const since = Date.now();
      await deviceAct(pc, 'block');
      await closed(host, since);
      await deviceAct(pc, 'allow');
      await seated(await rebooted(pc));
    });

    it('rule-11 after a revoked key the PC is back at once with a new key and boot id', async () => {
      const pc = await newPc();
      const host = await seated(pc);
      const since = Date.now();
      const revoked = await api.request(
        'POST',
        `/branches/${pc.branch.id}/setup-codes/${pc.branch.codeId}/revoke`,
        { token: manager.token },
      );
      expect(revoked.status, revoked.text).toBe(200);
      await closed(host, since);
      const branch = await setupKey(pc.branch.id);
      const bootId = randomUUID();
      const reply = await tokenReply(pc.mac, bootId, branch.key);
      expect([reply.status, reply.json?.code]).toEqual([200, undefined]);
      await seated({ ...pc, branch, bootId, token: reply.json?.accessToken as string });
    });

    it('rule-11 the replacing PC is back at once with a new boot id', async () => {
      const old = await newPc();
      const spare = await newPc(old.branch);
      const host = await seated(spare);
      const since = Date.now();
      await deviceAct(spare, 'replace', { stationId: old.stationId });
      await closed(host, since);
      const reply = await tokenReply(spare.mac, randomUUID(), spare.branch.key);
      expect([reply.status, reply.json?.code]).toEqual([200, undefined]);
    });
  });
});

// ------------------------------------------------------------------ P2-38 criterion 4

describe("P2-38 seat state never includes a session with another boot id than the socket's", () => {
  /** Every seat state of the socket, after waiting for one at or after `from`. */
  async function neverHas(host: Host, session: string, from = 0): Promise<void> {
    await host.seat(from);
    await sleep(500);
    for (const frame of host.all('host.seat_state')) {
      expect(sessionOf(frame.data)?.sessionId, frame.text).not.toBe(session);
    }
  }

  for (const status of ['active', 'pending'] as const) {
    it(`rule-11 after a reboot the ${status} session of the old boot is in no seat state`, async () => {
      const pc = await newPc();
      const session = await sit(pc, await newGuest(pc.branch.id), { status });
      const host = await connect(await rebooted(pc));
      await neverHas(host, session);
      expect(host.last('host.seat_state')).not.toHaveProperty('session');
    });
  }

  it('rule-11 a session of another boot id that appears while connected is not sent at the next renewal', async () => {
    const pc = await newPc();
    const host = await seated(pc);
    const session = await sit(pc, await newGuest(pc.branch.id), { bootId: randomUUID() });
    const from = await renew(host, pc);
    await neverHas(host, session, from);
  });

  it('rule-11 nor in any message sent because of a settings or seat change', async () => {
    const pc = await newPc();
    const host = await seated(pc);
    const session = await sit(pc, await newGuest(pc.branch.id, 'Old Boot Guest'), {
      bootId: randomUUID(),
    });
    const from = host.frames.length;
    await changeSettings(pc.branch, { guestSignInEnabled: false });
    await changeStation(pc, { lockMode: 'lock_on' });
    await host.config(from, (d) => d.lockMode === 'lock_on' && d.guestSignInEnabled === false);
    await sleep(500);
    for (const frame of host.all('host.seat_state')) {
      expect(sessionOf(frame.data)?.sessionId).not.toBe(session);
    }
    expect(host.frames.map((f) => f.text).join()).not.toContain('Old Boot Guest');
  });

  it('rule-11 a reboot while the old socket is gone sends the new boot nothing of the old session', async () => {
    const pc = await newPc();
    const session = await sit(pc, await newGuest(pc.branch.id));
    const host = await seated(pc);
    expect(sessionOf(host.last('host.seat_state'))?.sessionId).toBe(session);
    const again = await connect(await rebootedAfter(host, pc));
    await neverHas(again, session);
  });
});
