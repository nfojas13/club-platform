// Acceptance tests of P2-11 (member and guest sign-in from a PC), written from the criteria and notes
// in docs/PLAN.md, spec rules 1, 10 and 11, the contract and ADRs 0023, 0024 and 0027, not from the
// builder's code. Every password here is made up.
//
// Real sockets on 127.0.0.1. Every answer of a /client route is checked against the contract, and so
// is every frame a socket gets. No test waits for minutes: limit windows are passed by moving the
// stored tries into the past, and the per-address delay is recorded instead of slept.
//
// The "held lock" tests make one order of two operations certain: a superuser transaction holds a
// row, the operations queue behind it one after the other, and then it commits.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { HOST_SOCKET_PATH } from '@club/contracts';
import { hash } from '@node-rs/argon2';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { AuthModule } from '../../src/modules/auth/index.js';
import { addressOf } from '../helpers.js';
import { ApiHarness, PASSWORD, type ApiReply, type SignedIn } from './api-harness.js';

// ------------------------------------------------------------------ the contract

const document = JSON.parse(
  readFileSync(createRequire(import.meta.url).resolve('@club/contracts/openapi.json'), 'utf8'),
) as {
  paths: Record<
    string,
    Record<
      string,
      {
        operationId?: string;
        responses: Record<string, { content?: Record<string, { schema: { $ref: string } }> }>;
      }
    >
  >;
  components: {
    responses: Record<string, { content?: Record<string, { schema: { $ref: string } }> }>;
  };
};
const apiAjv = new Ajv2020({ strict: true, allowUnionTypes: true });
addFormats.default(apiAjv);
apiAjv.addVocabulary(Object.keys(document));
apiAjv.addSchema(document, 'api');

function check(ref: string, body: unknown, what: string): void {
  const validate = apiAjv.getSchema(`api${ref}`);
  expect(validate, `no schema ${ref}`).toBeDefined();
  expect(validate?.(body) ? [] : validate?.errors, what).toEqual([]);
}

/** The answer is what the contract says this operation answers with this status. */
function matchesOperation(method: string, path: string, reply: ApiReply): void {
  const operation = document.paths[path]?.[method.toLowerCase()];
  expect(operation, `${method} ${path} is in the contract`).toBeDefined();
  const what = `${method} ${path} ${reply.status} ${reply.text}`;
  if (reply.status === 204) {
    expect(reply.text, what).toBe('');
  } else if (reply.status < 300) {
    const ref =
      operation?.responses[String(reply.status)]?.content?.['application/json']?.schema.$ref;
    expect(ref, `the contract has no ${reply.status}: ${what}`).toBeDefined();
    check(ref as string, reply.json, what);
  } else {
    const ref = document.components.responses.Problem?.content?.['application/problem+json']?.schema
      .$ref as string;
    expect(reply.headers.get('content-type'), what).toContain('application/problem+json');
    check(ref, reply.json, what);
  }
  if (reply.status !== 404) {
    expect(reply.headers.get('cache-control'), what).toBe('no-store');
  }
  if (reply.status === 429) {
    expect(Number(reply.headers.get('retry-after')), what).toBeGreaterThanOrEqual(1);
  }
}

const eventsAjv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(eventsAjv);
let eventsId = '';
for (const name of ['common', 'identity', 'places', 'play', 'events']) {
  const schema = JSON.parse(
    readFileSync(
      new URL(`../../../../packages/contracts/schemas/${name}.schema.json`, import.meta.url),
      'utf8',
    ),
  ) as { $id: string };
  eventsAjv.addSchema(schema);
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
  readonly body: unknown;
  readonly text: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sockets = new Set<WebSocket>();
const opened: Host[] = [];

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

  async wait(
    type: string,
    from = 0,
    fits: (data: Data) => boolean = () => true,
    ms = 5_000,
  ): Promise<Frame> {
    const until = Date.now() + ms;
    for (;;) {
      const found = this.frames.slice(from).find((f) => f.type === type && fits(f.data));
      if (found) return found;
      const log = this.frames.slice(from).map((f) => f.text);
      if (this.closeCode !== undefined) {
        throw new Error(`closed ${this.closeCode} before ${type}: ${log.join()}`);
      }
      if (Date.now() > until) throw new Error(`no such ${type} in ${ms} ms: ${log.join()}`);
      await sleep(10);
    }
  }

  seat(from = 0, fits?: (data: Data) => boolean): Promise<Frame> {
    return this.wait('host.seat_state', from, fits);
  }

  lastSession(): { sessionId: string } | undefined {
    const last = this.frames.filter((f) => f.type === 'host.seat_state').at(-1);
    return last?.data.session as { sessionId: string } | undefined;
  }

  async close(): Promise<void> {
    this.socket.close();
    await this.closed;
    // The server learns of the close a moment after the PC does.
    await sleep(150);
  }
}

const sessionIn = (data: Data) => (data.session as { sessionId?: string } | undefined)?.sessionId;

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
  readonly ip: string;
  token: string;
}

interface Member {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
}

const TEMP = 'fake-temp-pass-one';
const TEMP2 = 'fake-temp-pass-two';
const NEW = 'fake-new-pass-three';
const WRONG = 'fake-wrong-pass-zzz';
const ARGON = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };

let api: ApiHarness;
let manager: SignedIn;
let macs = 0;
let addresses = 0;
let names = 0;
/** Every delay the server's sign-in asked for. */
let delays: number[] = [];
const tokens: string[] = [];

const nextIp = (): string => {
  const n = ++addresses;
  return `10.${50 + (n >> 16)}.${(n >> 8) & 255}.${n & 255}`;
};

async function setupKey(branchId: string): Promise<Branch> {
  const reply = await api.request('POST', `/branches/${branchId}/setup-codes`, {
    token: manager.token,
  });
  expect(reply.status, reply.text).toBe(201);
  return { id: branchId, key: (reply.json?.setupCode as string).split(':').pop() as string };
}

const newBranch = async (): Promise<Branch> => setupKey(await api.createBranch());

async function token(mac: string, bootId: string, key: string): Promise<string> {
  const reply = await api.request('POST', '/devices/token', {
    body: { setupKey: key, macAddress: mac, bootId, clientVersion: '1.0.0' },
  });
  expect(reply.status, reply.text).toBe(200);
  const made = reply.json?.accessToken as string;
  tokens.push(made);
  return made;
}

/** A PC with a seat and a token, not connected. */
async function newPc(at?: Branch): Promise<Pc> {
  const branch = at ?? (await newBranch());
  const n = ++macs;
  const mac = `02:11:00:00:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
  const added = await api.request('POST', '/devices/hello', {
    body: { setupKey: branch.key, macAddress: mac, clientVersion: '1.0.0' },
  });
  expect(added.status, added.text).toBe(200);
  const bootId = randomUUID();
  return {
    mac,
    bootId,
    branch,
    ip: nextIp(),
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
  await host.seat();
  return host;
}

/** A PC that is connected, as `/client` routes ask. */
async function livePc(at?: Branch): Promise<{ pc: Pc; host: Host }> {
  const pc = await newPc(at);
  return { pc, host: await connect(pc) };
}

async function newMember(homeBranchId: string, username?: string): Promise<Member> {
  const name = username ?? `p11-member-${++names}`;
  const reply = await api.request('POST', '/customers', {
    token: manager.token,
    body: {
      username: name,
      displayName: `Display ${name}`,
      temporaryPassword: TEMP,
      consent: true,
      homeBranchId,
    },
  });
  expect(reply.status, reply.text).toBe(201);
  return { id: reply.json?.id as string, username: name, displayName: `Display ${name}` };
}

/** A member whose password (`TEMP`) is no longer a temporary one. */
async function readyMember(homeBranchId: string, username?: string): Promise<Member> {
  const member = await newMember(homeBranchId, username);
  await api.query('UPDATE customers SET must_change_password = false WHERE id = $1', [member.id]);
  return member;
}

interface Extra {
  readonly ip?: string;
  /** Overrides the PC's token; `null` sends none. */
  readonly token?: string | null;
}

/** A call of a `/client` route, its answer checked against the contract. */
async function client(
  pc: Pc,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  extra: Extra = {},
): Promise<ApiReply> {
  const bearer = extra.token === undefined ? pc.token : extra.token;
  const reply = await api.request(method, path, {
    ...(bearer === null ? {} : { token: bearer }),
    ...(body === undefined ? {} : { body }),
    headers: { 'x-forwarded-for': extra.ip ?? pc.ip },
  });
  matchesOperation(method, path, reply);
  return reply;
}

const login = (pc: Pc, username: string, password = TEMP, extra?: Extra) =>
  client(pc, 'POST', '/client/login', { username, password }, extra);
const change = (
  pc: Pc,
  username: string,
  currentPassword = TEMP,
  newPassword = NEW,
  extra?: Extra,
) =>
  client(pc, 'POST', '/client/change-password', { username, currentPassword, newPassword }, extra);
const guest = (pc: Pc, extra?: Extra) => client(pc, 'POST', '/client/guest', undefined, extra);
const me = (pc: Pc, extra?: Extra) => client(pc, 'GET', '/client/me', undefined, extra);
const logout = (pc: Pc, sessionId: string, more: Data = {}) =>
  client(pc, 'POST', '/client/logout', { sessionId, ...more });

/** Every operation of a PC that P2-11 serves, with a body that is valid. */
const OPERATIONS = [
  ['/client/login', (pc: Pc, m: Member, x?: Extra) => login(pc, m.username, TEMP, x)],
  [
    '/client/change-password',
    (pc: Pc, m: Member, x?: Extra) => change(pc, m.username, TEMP, NEW, x),
  ],
  ['/client/guest', (pc: Pc, _m: Member, x?: Extra) => guest(pc, x)],
  ['/client/me', (pc: Pc, _m: Member, x?: Extra) => me(pc, x)],
  [
    '/client/logout',
    (pc: Pc, _m: Member, x?: Extra) =>
      client(pc, 'POST', '/client/logout', { sessionId: randomUUID() }, x),
  ],
] as const;

const outcome = (r: ApiReply) => [r.status, r.json?.code];

function signedIn(reply: ApiReply): string {
  expect(reply.status, reply.text).toBe(200);
  return reply.json?.sessionId as string;
}

const one = async (sql: string, values: unknown[] = []) => (await api.query(sql, values))[0];
const sessionRow = (id: string) => one('SELECT * FROM sessions WHERE id = $1', [id]);
const openOf = (column: 'station_id' | 'customer_id', id: string) =>
  api.query(`SELECT * FROM sessions WHERE ${column} = $1 AND status <> 'ended'`, [id]);
const sessionsOf = (customerId: string) =>
  api.query('SELECT * FROM sessions WHERE customer_id = $1', [customerId]);
const events = (sessionId: string, type?: string) =>
  api.query(
    `SELECT * FROM session_events WHERE session_id = $1 AND ($2::text IS NULL OR type = $2)`,
    [sessionId, type ?? null],
  );
const audits = (entityId: string, action: string) =>
  api.query('SELECT * FROM audit_log WHERE entity_id = $1 AND action = $2', [entityId, action]);
const customer = (id: string) => one('SELECT * FROM customers WHERE id = $1', [id]);
const guests = async () =>
  (await one(`SELECT count(*)::int AS n FROM customers WHERE kind = 'guest'`))?.n as number;

/** A session written directly, for states that no route of Phase 2 makes yet. */
async function sit(
  pc: Pc,
  customerId: string,
  { status = 'active', bootId = pc.bootId, startsIn = '0 seconds' } = {},
): Promise<string> {
  const row = await one(
    `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id, status,
                           pending_since, started_at)
     VALUES (uuidv7(), $1, $2, $3, 'pc', $4, $5, CASE WHEN $5 = 'pending' THEN now() END,
             now() + $6::interval)
     RETURNING id`,
    [pc.branch.id, pc.stationId, customerId, bootId, status, startsIn],
  );
  return row?.id as string;
}

async function versionOf(table: 'stations' | 'devices' | 'customers', id: string) {
  return (await one(`SELECT version FROM ${table} WHERE id = $1`, [id]))?.version as number;
}

async function deviceAct(pc: Pc, action: string, extra: object = {}): Promise<ApiReply> {
  return api.request('POST', `/branches/${pc.branch.id}/devices/${pc.id}/${action}`, {
    token: manager.token,
    body: { version: await versionOf('devices', pc.id), ...extra },
  });
}

async function retire(branchId: string, stationId: string, as = manager): Promise<ApiReply> {
  const version = await versionOf('stations', stationId);
  return api.request('DELETE', `/branches/${branchId}/stations/${stationId}?version=${version}`, {
    token: as.token,
  });
}

async function setGuestSignIn(branch: Branch, enabled: boolean): Promise<void> {
  const path = `/branches/${branch.id}/pc-settings`;
  const current = await api.request('GET', path, { token: manager.token });
  const reply = await api.request('PATCH', path, {
    token: manager.token,
    body: { version: current.json?.version, guestSignInEnabled: enabled },
  });
  expect(reply.status, reply.text).toBe(200);
}

const disable = async (member: Member) =>
  api.request('POST', `/customers/${member.id}/disable`, {
    token: manager.token,
    body: { version: await versionOf('customers', member.id), reason: 'fake reason' },
  });

const resetPassword = async (member: Member) =>
  api.request('POST', `/customers/${member.id}/reset-password`, {
    token: manager.token,
    body: { version: await versionOf('customers', member.id), temporaryPassword: TEMP2 },
  });

/** Moves the stored sign-in tries into the past, as if that time had gone by. */
const passTime = (seconds: number) =>
  api.query(`UPDATE login_attempts SET attempted_at = attempted_at - make_interval(secs => $1)`, [
    seconds,
  ]);

// ------------------------------------------------------------------ held locks

const waiters = async () =>
  (
    await one(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    )
  )?.n as number;

/**
 * True once `count` connections wait for a lock. False when `reply` answered first (it did not wait)
 * or nothing waited in 3 s.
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

/**
 * Holds one row (FOR NO KEY UPDATE) while `work` queues operations behind it, then commits.
 * `work` must not await an operation that waits for the row; it returns them in an object.
 */
async function holding<T>(
  table: 'customers' | 'stations' | 'devices',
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

beforeAll(async () => {
  const register = AuthModule.register.bind(AuthModule);
  vi.spyOn(AuthModule, 'register').mockImplementation((options) =>
    register({
      ...options,
      sleep: (ms: number) => {
        delays.push(ms);
        return Promise.resolve();
      },
    }),
  );
  api = await ApiHarness.start({
    authEnv: { TRUST_PROXY: '1', AUTH_HASH_QUEUE_MAX: '500' },
    pcConfig: {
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

afterAll(async () => {
  vi.restoreAllMocks();
  await api?.close();
});

afterEach(() => {
  for (const socket of sockets) socket.terminate();
  sockets.clear();
  delays = [];
  for (const frame of opened.splice(0).flatMap((host) => host.frames)) {
    const def = SCHEMA_OF[frame.type];
    expect(def, `a PC got a message of type ${frame.type}`).toBeDefined();
    const validate = eventsAjv.getSchema(`${eventsId}#/$defs/${def}`) as ValidateFunction;
    expect(validate(frame.body) ? [] : validate.errors, `${def}: ${frame.text}`).toEqual([]);
  }
});

// ------------------------------------------------------------------ signing in

describe('a member signs in at a PC', () => {
  it('rule-01 the server starts one active session with its own time and the boot id of the token', async () => {
    const { pc, host } = await livePc();
    const member = await readyMember(pc.branch.id);
    const from = host.frames.length;
    const before = (await one('SELECT now() AS t'))?.t as Date;
    const reply = await login(pc, member.username);
    const id = signedIn(reply);
    expect(reply.json).toMatchObject({ customerKind: 'member', displayName: member.displayName });
    const row = await sessionRow(id);
    expect(row).toMatchObject({
      branch_id: pc.branch.id,
      station_id: pc.stationId,
      customer_id: member.id,
      status: 'active',
      started_by: 'pc',
      started_by_operator_id: null,
      boot_id: pc.bootId,
    });
    expect((row?.started_at as Date).getTime()).toBeGreaterThanOrEqual(before.getTime() - 5);
    expect(
      Math.abs(Date.parse(reply.json?.startedAt as string) - (row?.started_at as Date).getTime()),
    ).toBeLessThan(2);
    expect(await events(id, 'started')).toHaveLength(1);
    expect((await events(id, 'started'))[0]).toMatchObject({ station_id: pc.stationId });
    expect(await audits(id, 'session.started')).toHaveLength(1);
    await host.seat(from, (d) => sessionIn(d) === id);
  });

  it('rule-11 the new session survives token renewals on the same socket (P2-38 note)', async () => {
    const { pc, host } = await livePc();
    const member = await readyMember(pc.branch.id);
    const id = signedIn(await login(pc, member.username));
    for (let round = 0; round < 2; round += 1) {
      pc.token = await token(pc.mac, pc.bootId, pc.branch.key);
      const from = host.frames.length;
      host.send(authenticate(pc));
      await host.wait('host.authenticated', from);
      expect(sessionIn((await host.seat(from)).data)).toBe(id);
    }
    expect(await sessionRow(id)).toMatchObject({ status: 'active', boot_id: pc.bootId });
    expect((await me(pc)).json?.session).toMatchObject({ sessionId: id });
  });

  it('the username is taken without regard to case', async () => {
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    signedIn(await login(pc, member.username.toUpperCase()));
  });

  it('rule-10 a member of another home branch signs in; the session belongs to the branch of the PC', async () => {
    const home = await api.createBranch();
    const { pc } = await livePc();
    const member = await readyMember(home);
    const id = signedIn(await login(pc, member.username));
    expect(await sessionRow(id)).toMatchObject({ branch_id: pc.branch.id });
  });

  it('rule-10 a token of an operator, no token and a forged one are refused on every /client route', async () => {
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    const before = await guests();
    for (const [path, call] of OPERATIONS) {
      for (const bearer of [null, manager.token, `${pc.token}x`]) {
        const reply = await call(pc, member, { token: bearer });
        expect(outcome(reply), `${path} ${reply.text}`).toEqual([401, 'unauthenticated']);
      }
    }
    expect(await sessionsOf(member.id)).toEqual([]);
    expect(await guests()).toBe(before);
  });

  it("rule-10 a PC's token is refused on an operator route", async () => {
    const { pc } = await livePc();
    signedIn(await guest(pc));
    const reply = await api.request('GET', `/branches/${pc.branch.id}/stations`, {
      token: pc.token,
    });
    expect(reply.status, reply.text).toBe(401);
  });

  it.each([
    ['block', 'device_blocked'],
    ['remove', 'device_removed'],
  ])('rule-10 after %s the PC is refused on every /client route', async (action, code) => {
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    expect((await deviceAct(pc, action)).status).toBe(200);
    for (const [path, call] of OPERATIONS) {
      const reply = await call(pc, member);
      expect(outcome(reply), `${path} ${reply.text}`).toEqual([403, code]);
    }
    expect(await sessionsOf(member.id)).toEqual([]);
  });

  it('a body with a missing or unknown field is refused and starts nothing', async () => {
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    for (const [path, body] of [
      ['/client/login', { username: member.username }],
      ['/client/login', { username: member.username, password: TEMP, stationId: pc.stationId }],
      ['/client/change-password', { username: member.username, currentPassword: TEMP }],
      ['/client/logout', {}],
      ['/client/logout', { sessionId: randomUUID(), stationId: pc.stationId }],
    ] as const) {
      const reply = await client(pc, 'POST', path, body);
      expect(outcome(reply), `${path} ${reply.text}`).toEqual([400, 'validation_failed']);
    }
    expect(await sessionsOf(member.id)).toEqual([]);
  });
});

// ------------------------------------------------------------------ same answer

describe('wrong name, wrong password and disabled member give the same answer', () => {
  it('rule-10 the answers are identical and nothing is started', async () => {
    const { pc } = await livePc();
    const good = await readyMember(pc.branch.id);
    const disabled = await readyMember(pc.branch.id);
    expect((await disable(disabled)).status).toBe(200);
    const disabledTemporary = await newMember(pc.branch.id);
    expect((await disable(disabledTemporary)).status).toBe(200);
    const temporary = await newMember(pc.branch.id);
    const replies = [
      await login(pc, 'p11-nobody-at-all', TEMP),
      await login(pc, good.username, WRONG),
      await login(pc, disabled.username, TEMP),
      await login(pc, disabledTemporary.username, TEMP),
      await login(pc, temporary.username, WRONG),
      await change(pc, 'p11-nobody-either'),
      await change(pc, disabled.username),
    ];
    const shape = (r: ApiReply) => ({
      status: r.status,
      body: { ...r.json, instance: undefined, requestId: undefined, traceId: undefined },
      retryAfter: r.headers.get('retry-after'),
    });
    expect(outcome(replies[0]!)).toEqual([401, 'invalid_credentials']);
    for (const reply of replies) expect(shape(reply), reply.text).toEqual(shape(replies[0]!));
    for (const m of [good, disabled, disabledTemporary, temporary]) {
      expect(await sessionsOf(m.id)).toEqual([]);
    }
    // A disabled member's password is not changed.
    expect((await customer(disabled.id))?.must_change_password).toBe(false);
  });

  it('rule-10 the three take about the same time, so the answer does not tell which names exist', async () => {
    const branch = await newBranch();
    const good = await readyMember(branch.id);
    const disabled = await readyMember(branch.id);
    expect((await disable(disabled)).status).toBe(200);
    const times = { wrong: [] as number[], unknown: [] as number[], disabled: [] as number[] };
    const timed = async (pc: Pc, name: string, password: string, into: number[]) => {
      const start = performance.now();
      const reply = await login(pc, name, password);
      into.push(performance.now() - start);
      expect(outcome(reply)).toEqual([401, 'invalid_credentials']);
    };
    for (let i = 0; i < 7; i += 1) {
      const { pc } = await livePc(branch);
      await timed(pc, good.username, WRONG, times.wrong);
      await timed(pc, `p11-unknown-${i}`, WRONG, times.unknown);
      await timed(pc, disabled.username, TEMP, times.disabled);
    }
    const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1]!;
    const wrong = median(times.wrong);
    for (const other of [median(times.unknown), median(times.disabled)]) {
      expect(other, JSON.stringify(times)).toBeGreaterThan(wrong * 0.5);
      expect(other, JSON.stringify(times)).toBeLessThan(wrong * 2 + 40);
    }
  });
});

// ------------------------------------------------------------------ temporary password

describe('a temporary password allows only choosing a new one', () => {
  it('rule-10 login answers password_change_required and starts no session', async () => {
    const { pc, host } = await livePc();
    const member = await newMember(pc.branch.id);
    const reply = await login(pc, member.username);
    expect(outcome(reply)).toEqual([403, 'password_change_required']);
    expect(await sessionsOf(member.id)).toEqual([]);
    expect((await me(pc)).json).not.toHaveProperty('session');
    await sleep(700);
    expect(host.lastSession()).toBeUndefined();
    expect((await customer(member.id))?.must_change_password).toBe(true);
  });

  it('change-password replaces it and signs in; only the new password works afterwards', async () => {
    const { pc, host } = await livePc();
    const member = await newMember(pc.branch.id);
    const from = host.frames.length;
    const id = signedIn(await change(pc, member.username));
    await host.seat(from, (d) => sessionIn(d) === id);
    expect(await sessionRow(id)).toMatchObject({
      status: 'active',
      customer_id: member.id,
      boot_id: pc.bootId,
      station_id: pc.stationId,
    });
    expect(await events(id, 'started')).toHaveLength(1);
    expect((await customer(member.id))?.must_change_password).toBe(false);
    expect(await audits(member.id, 'customer.password_changed')).toHaveLength(1);
    expect((await logout(pc, id)).status).toBe(204);
    expect(outcome(await login(pc, member.username, TEMP))).toEqual([401, 'invalid_credentials']);
    signedIn(await login(pc, member.username, NEW));
  });

  it.each([
    ['the same as the temporary one', TEMP, 'password_unchanged'],
    ['a common one', '12345678', 'password_too_weak'],
  ])('rule-10 a new password that is %s is refused', async (_what, newPassword, code) => {
    const { pc } = await livePc();
    const member = await newMember(pc.branch.id);
    const before = await customer(member.id);
    const reply = await change(pc, member.username, TEMP, newPassword);
    expect(outcome(reply)).toEqual([400, 'validation_failed']);
    expect(reply.json?.errors).toEqual([{ pointer: '/newPassword', code }]);
    expect(await sessionsOf(member.id)).toEqual([]);
    expect(await customer(member.id)).toEqual(before);
  });

  it('rule-10 a new password that holds the username, or is under 8 characters, is refused', async () => {
    const { pc } = await livePc();
    const member = await newMember(pc.branch.id);
    for (const newPassword of [member.username, 'short12']) {
      const reply = await change(pc, member.username, TEMP, newPassword);
      expect(outcome(reply), reply.text).toEqual([400, 'validation_failed']);
    }
    expect(await sessionsOf(member.id)).toEqual([]);
    expect((await customer(member.id))?.must_change_password).toBe(true);
  });

  it('rule-10 a wrong current password changes nothing', async () => {
    const { pc } = await livePc();
    const member = await newMember(pc.branch.id);
    const before = await customer(member.id);
    expect(outcome(await change(pc, member.username, WRONG))).toEqual([401, 'invalid_credentials']);
    expect(await customer(member.id)).toEqual(before);
    expect(await sessionsOf(member.id)).toEqual([]);
  });
});

// ------------------------------------------------------------------ one per member and station

describe('one session per member and per station', () => {
  it('rule-01 a second member at a taken station is refused with station_in_use', async () => {
    const { pc } = await livePc();
    const first = await readyMember(pc.branch.id);
    const second = await readyMember(pc.branch.id);
    const id = signedIn(await login(pc, first.username));
    expect(outcome(await login(pc, second.username))).toEqual([409, 'station_in_use']);
    expect(outcome(await guest(pc))).toEqual([409, 'station_in_use']);
    expect(await sessionRow(id)).toMatchObject({ status: 'active' });
    expect(await sessionsOf(second.id)).toEqual([]);
  });

  it('rule-10 a member active elsewhere, also in another branch, is refused with member_in_use', async () => {
    const { pc } = await livePc();
    const { pc: same } = await livePc(pc.branch);
    const { pc: away } = await livePc();
    const member = await readyMember(pc.branch.id);
    const id = signedIn(await login(pc, member.username));
    for (const other of [same, away]) {
      expect(outcome(await login(other, member.username))).toEqual([409, 'member_in_use']);
      expect(await openOf('station_id', other.stationId)).toEqual([]);
    }
    expect(await sessionRow(id)).toMatchObject({ status: 'active', version: 1 });
  });

  it('rule-10 a wrong password does not tell that the member is active elsewhere', async () => {
    const { pc } = await livePc();
    const { pc: other } = await livePc();
    const member = await readyMember(pc.branch.id);
    signedIn(await login(pc, member.username));
    expect(outcome(await login(other, member.username, WRONG))).toEqual([
      401,
      'invalid_credentials',
    ]);
  });

  it('rule-11 a pending session of the member elsewhere is ended and replaced', async () => {
    const { pc: old, host: oldHost } = await livePc();
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    const first = signedIn(await login(old, member.username));
    // The old PC has to have been told of the session, or losing it is no change to send.
    await oldHost.seat(0, (d) => sessionIn(d) === first);
    await api.query(`UPDATE sessions SET status = 'pending', pending_since = now() WHERE id = $1`, [
      first,
    ]);
    const from = oldHost.frames.length;
    const second = signedIn(await login(pc, member.username));
    expect(second).not.toBe(first);
    expect(await sessionRow(first)).toMatchObject({
      status: 'ended',
      end_reason: 'signed_in_elsewhere',
    });
    expect(await events(first, 'ended')).toHaveLength(1);
    expect(await openOf('customer_id', member.id)).toHaveLength(1);
    await oldHost.seat(from, (d) => d.session === undefined);
  });

  it('rule-10 a refused sign-in leaves the pending session elsewhere as it was', async () => {
    const { pc: old } = await livePc();
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    const first = await sit(old, member.id, { status: 'pending' });
    expect(outcome(await login(pc, member.username, WRONG))).toEqual([401, 'invalid_credentials']);
    signedIn(await guest(pc));
    expect(outcome(await login(pc, member.username))).toEqual([409, 'station_in_use']);
    expect(await sessionRow(first)).toMatchObject({ status: 'pending' });
  });

  /** One answer is 200; every other is one of the refusals, and nothing fails. */
  function oneWins(replies: ApiReply[], codes: readonly string[]): string {
    const all = replies.map((r) => `${r.status} ${r.text}`);
    expect(replies.filter((r) => r.status === 200).length, all.join()).toBe(1);
    for (const reply of replies.filter((r) => r.status !== 200)) {
      expect([...codes, 'rate_limited'], all.join()).toContain(reply.json?.code);
    }
    return replies.find((r) => r.status === 200)?.json?.sessionId as string;
  }

  it('rule-11 one member at 20 PCs at once gets exactly one session', async () => {
    const branch = await newBranch();
    const member = await readyMember(branch.id);
    const pcs: Pc[] = [];
    for (let i = 0; i < 20; i += 1) pcs.push((await livePc(branch)).pc);
    const replies = await Promise.all(pcs.map((pc) => login(pc, member.username)));
    const id = oneWins(replies, ['member_in_use']);
    expect((await openOf('customer_id', member.id)).map((s) => s.id)).toEqual([id]);
    expect(await sessionsOf(member.id)).toHaveLength(1);
  });

  it('rule-11 20 members at one PC at once give exactly one session', async () => {
    const { pc } = await livePc();
    const members: Member[] = [];
    for (let i = 0; i < 20; i += 1) members.push(await readyMember(pc.branch.id));
    const replies = await Promise.all(members.map((m) => login(pc, m.username)));
    const id = oneWins(replies, ['station_in_use']);
    expect((await openOf('station_id', pc.stationId)).map((s) => s.id)).toEqual([id]);
    expect(await events(id, 'started')).toHaveLength(1);
  });

  it('rule-11 20 submits of one sign-in give one session and one started event', async () => {
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    const replies = await Promise.all(
      Array.from({ length: 20 }, () => login(pc, member.username, TEMP, { ip: nextIp() })),
    );
    const id = oneWins(replies, ['station_in_use', 'member_in_use']);
    expect(await sessionsOf(member.id)).toHaveLength(1);
    expect(await events(id, 'started')).toHaveLength(1);
  });

  it('rule-11 20 guest sign-ins at one PC give one session and one guest', async () => {
    const { pc } = await livePc();
    const before = await guests();
    const replies = await Promise.all(Array.from({ length: 20 }, () => guest(pc)));
    const id = oneWins(replies, ['station_in_use']);
    expect((await openOf('station_id', pc.stationId)).map((s) => s.id)).toEqual([id]);
    expect(await guests(), 'a refused guest sign-in leaves no guest behind').toBe(before + 1);
  });
});

// ------------------------------------------------------------------ guests

describe('guest sign-in', () => {
  it('rule-01 creates a guest customer of the branch and a session', async () => {
    const { pc, host } = await livePc();
    const before = await guests();
    const from = host.frames.length;
    const reply = await guest(pc);
    const id = signedIn(reply);
    expect(reply.json?.customerKind).toBe('guest');
    expect(await guests()).toBe(before + 1);
    const row = await sessionRow(id);
    expect(row).toMatchObject({
      station_id: pc.stationId,
      status: 'active',
      started_by: 'pc',
      boot_id: pc.bootId,
    });
    expect(await customer(row?.customer_id as string)).toMatchObject({
      kind: 'guest',
      home_branch_id: pc.branch.id,
      display_name: reply.json?.displayName,
      username: null,
      password_hash: null,
    });
    expect(await events(id, 'started')).toHaveLength(1);
    expect(await audits(id, 'session.started')).toHaveLength(1);
    await host.seat(from, (d) => sessionIn(d) === id);
  });

  it('rule-10 is refused at the API when the branch turned it off, and only in that branch', async () => {
    const { pc } = await livePc();
    const { pc: other } = await livePc();
    await setGuestSignIn(pc.branch, false);
    const before = await guests();
    expect(outcome(await guest(pc))).toEqual([409, 'guest_sign_in_off']);
    expect(await guests()).toBe(before);
    expect(await openOf('station_id', pc.stationId)).toEqual([]);
    signedIn(await guest(other));
    // Members are not affected, and turning it on again works at once.
    const member = await readyMember(pc.branch.id);
    const id = signedIn(await login(pc, member.username));
    expect((await logout(pc, id)).status).toBe(204);
    await setGuestSignIn(pc.branch, true);
    signedIn(await guest(pc));
  });
});

// ------------------------------------------------------------------ station state

describe('refused when the station is in maintenance or retired', () => {
  const STARTS = [
    ['login', (pc: Pc, m: Member) => login(pc, m.username)],
    ['change-password', (pc: Pc, m: Member) => change(pc, m.username)],
    ['guest sign-in', (pc: Pc) => guest(pc)],
  ] as const;

  it.each(STARTS)('rule-10 maintenance refuses %s with station_unavailable', async (_n, start) => {
    const { pc } = await livePc();
    const member =
      _n === 'change-password' ? await newMember(pc.branch.id) : await readyMember(pc.branch.id);
    await api.query(`UPDATE stations SET service_state = 'maintenance' WHERE id = $1`, [
      pc.stationId,
    ]);
    const before = await guests();
    expect(outcome(await start(pc, member))).toEqual([409, 'station_unavailable']);
    expect(await openOf('station_id', pc.stationId)).toEqual([]);
    expect(await guests()).toBe(before);
  });

  it.each(STARTS)('rule-10 a retired station refuses %s', async (_n, start) => {
    const { pc } = await livePc();
    const member =
      _n === 'change-password' ? await newMember(pc.branch.id) : await readyMember(pc.branch.id);
    // No route retires a station that has a PC; the state is written directly.
    await api.query('UPDATE stations SET retired = true WHERE id = $1', [pc.stationId]);
    const reply = await start(pc, member);
    expect(['station_unavailable', 'device_unknown', 'station_offline'], reply.text).toContain(
      reply.json?.code,
    );
    expect(await openOf('station_id', pc.stationId)).toEqual([]);
  });
});

// ------------------------------------------------------------------ sign-out

describe('sign-out ends the session once', () => {
  it('rule-01 ends it with signed_out, one event, and the PC gets the new seat state', async () => {
    const { pc, host } = await livePc();
    const member = await readyMember(pc.branch.id);
    const id = signedIn(await login(pc, member.username));
    await host.seat(0, (d) => sessionIn(d) === id);
    const from = host.frames.length;
    expect((await logout(pc, id)).status).toBe(204);
    const row = await sessionRow(id);
    expect(row).toMatchObject({ status: 'ended', end_reason: 'signed_out' });
    expect((row?.ended_at as Date).getTime()).toBeGreaterThanOrEqual(
      (row?.started_at as Date).getTime(),
    );
    expect(await events(id, 'ended')).toHaveLength(1);
    expect(await audits(id, 'session.ended')).toHaveLength(1);
    await host.seat(from, (d) => d.session === undefined);
    expect((await me(pc)).json).not.toHaveProperty('session');
  });

  it('rule-11 a repeat succeeds without a second event, also 20 at once', async () => {
    const { pc } = await livePc();
    const id = signedIn(await guest(pc));
    const replies = await Promise.all(Array.from({ length: 20 }, () => logout(pc, id)));
    expect(replies.map((r) => r.status)).toEqual(Array<number>(20).fill(204));
    const after = await sessionRow(id);
    expect((await logout(pc, id, { signedOutOffline: true })).status).toBe(204);
    expect(await sessionRow(id)).toEqual(after);
    expect(await events(id, 'ended')).toHaveLength(1);
    expect(await audits(id, 'session.ended')).toHaveLength(1);
  });

  it('rule-11 a late report does not end the next session', async () => {
    const { pc } = await livePc();
    const first = signedIn(await guest(pc));
    expect((await logout(pc, first)).status).toBe(204);
    const next = signedIn(await guest(pc));
    expect((await logout(pc, first, { signedOutOffline: true })).status).toBe(204);
    expect(await sessionRow(next)).toMatchObject({ status: 'active', version: 1 });
  });

  it('rule-10 a PC cannot end a session of another seat or branch', async () => {
    const { pc } = await livePc();
    const { pc: neighbour } = await livePc(pc.branch);
    const { pc: away } = await livePc();
    const id = signedIn(await guest(pc));
    for (const other of [neighbour, away]) {
      expect((await logout(other, id)).status).toBe(204);
    }
    expect((await logout(pc, randomUUID())).status).toBe(204);
    expect(await sessionRow(id)).toMatchObject({ status: 'active', version: 1 });
    expect(await events(id, 'ended')).toEqual([]);
    expect(await audits(id, 'session.ended')).toEqual([]);
  });

  it('rule-11 a start time ahead of the clock (clock step) does not refuse the sign-out (P2-05 note)', async () => {
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    const id = await sit(pc, member.id, { startsIn: '1 hour' });
    expect((await logout(pc, id)).status).toBe(204);
    const row = await sessionRow(id);
    expect(row?.status).toBe('ended');
    expect(row?.ended_at).toEqual(row?.started_at);
  });
});

// ------------------------------------------------------------------ limits

describe('password tries are limited', () => {
  /** Five wrong tries of a name at a PC, each answered invalid_credentials. */
  async function fail(pc: Pc, username: string, times = 5): Promise<void> {
    for (let i = 0; i < times; i += 1) {
      expect(outcome(await login(pc, username, WRONG))).toEqual([401, 'invalid_credentials']);
    }
  }
  const limited = (reply: ApiReply) => {
    expect(outcome(reply), reply.text).toEqual([429, 'rate_limited']);
  };

  it('rule-10 per name and PC: after 5 failures the right password is refused at that PC only', async () => {
    const { pc } = await livePc();
    const { pc: other } = await livePc(pc.branch);
    const member = await readyMember(pc.branch.id);
    const second = await readyMember(pc.branch.id);
    await fail(pc, member.username);
    limited(await login(pc, member.username));
    limited(await login(pc, member.username.toUpperCase()));
    limited(await change(pc, member.username));
    expect(await sessionsOf(member.id)).toEqual([]);
    const id = signedIn(await login(pc, second.username));
    expect((await logout(pc, id)).status).toBe(204);
    signedIn(await login(other, member.username));
  });

  it('rule-10 the wait ends: after it the right password signs in', async () => {
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    await fail(pc, member.username);
    limited(await login(pc, member.username));
    await passTime(16 * 60);
    signedIn(await login(pc, member.username));
  });

  it('rule-10 an unknown name is limited the same way, so the limit tells nothing', async () => {
    const { pc } = await livePc();
    await fail(pc, 'p11-ghost-one');
    limited(await login(pc, 'p11-ghost-one', WRONG));
  });

  it('rule-10 wrong current passwords of change-password count in the same layer as login', async () => {
    const { pc } = await livePc();
    const member = await newMember(pc.branch.id);
    await fail(pc, member.username, 2);
    for (let i = 0; i < 3; i += 1) {
      expect(outcome(await change(pc, member.username, WRONG))).toEqual([
        401,
        'invalid_credentials',
      ]);
    }
    limited(await change(pc, member.username));
    limited(await login(pc, member.username));
    expect((await customer(member.id))?.must_change_password).toBe(true);
  });

  it('rule-10 parallel guesses of one name at one PC learn no more than the limit', async () => {
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    const replies = await Promise.all(
      Array.from({ length: 20 }, () => login(pc, member.username, WRONG, { ip: nextIp() })),
    );
    let failures = replies.filter((r) => r.status === 401).length;
    expect(failures).toBeLessThanOrEqual(5);
    expect(replies.filter((r) => r.status === 401 || r.status === 429)).toHaveLength(20);
    // A PC may be allowed one try at a time, so not all five need be used up yet. One after the
    // other, the rest are answered and then no more: five wrong guesses in all.
    for (let i = 0; i < 6; i += 1) {
      const reply = await login(pc, member.username, WRONG, { ip: nextIp() });
      if (reply.status === 429) break;
      expect(outcome(reply)).toEqual([401, 'invalid_credentials']);
      failures += 1;
    }
    expect(failures).toBe(5);
    limited(await login(pc, member.username));
    expect(await sessionsOf(member.id)).toEqual([]);
  });

  it.each([
    ['login', false],
    ['change-password', true],
  ])(
    'rule-10 per name over all PCs (%s): above 20 failures one attempt per 30 s, and it never locks',
    async (_n, useChange) => {
      const branch = await newBranch();
      const member = useChange ? await newMember(branch.id) : await readyMember(branch.id);
      const attempt = (pc: Pc, password: string) =>
        useChange ? change(pc, member.username, password) : login(pc, member.username, password);
      for (let p = 0; p < 5; p += 1) {
        const { pc } = await livePc(branch);
        for (let i = 0; i < 4; i += 1) {
          expect(outcome(await attempt(pc, WRONG))).toEqual([401, 'invalid_credentials']);
        }
      }
      // 20 is not above 20; the 21st failure is.
      const { pc: a } = await livePc(branch);
      const { pc: b } = await livePc(branch);
      const { pc: c } = await livePc(branch);
      expect(outcome(await attempt(a, WRONG))).toEqual([401, 'invalid_credentials']);
      const next = [await attempt(b, WRONG), await attempt(c, WRONG)];
      const refused = next.filter((r) => r.status === 429);
      expect(refused.length, next.map((r) => r.text).join()).toBeGreaterThanOrEqual(1);
      expect(Number(refused[0]!.headers.get('retry-after'))).toBeLessThanOrEqual(30);
      // Another name is not affected.
      const other = await readyMember(branch.id);
      const { pc: d } = await livePc(branch);
      signedIn(await login(d, other.username));
      await passTime(31);
      const { pc: e } = await livePc(branch);
      signedIn(await attempt(e, TEMP));
    },
  );

  it('rule-10 per source IP: above 50 failures each attempt is delayed, never refused', async () => {
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    const club = nextIp();
    // A first hop that the PC made up must not count: only what the trusted proxy added does.
    const from = () => ({ ip: `${nextIp()}, ${club}` });
    for (let i = 0; i < 50; i += 1) {
      const name = `p11-spray-${i}`;
      const reply =
        i % 2 === 0
          ? await login(pc, name, WRONG, from())
          : await change(pc, name, WRONG, NEW, from());
      expect(outcome(reply), `try ${i + 1}`).toEqual([401, 'invalid_credentials']);
    }
    expect(delays, 'nothing is delayed up to 50 failures').toEqual([]);
    await login(pc, 'p11-spray-50', WRONG, from());
    delays = [];
    expect(outcome(await login(pc, 'p11-spray-51', WRONG, from()))).toEqual([
      401,
      'invalid_credentials',
    ]);
    expect(delays.length, 'the attempt is delayed').toBe(1);
    expect(delays[0]).toBeGreaterThan(0);

    // Another club behind the same proxy is not delayed.
    delays = [];
    const { pc: elsewhere } = await livePc();
    const theirs = await readyMember(elsewhere.branch.id);
    signedIn(await login(elsewhere, theirs.username, TEMP, { ip: nextIp() }));
    expect(delays).toEqual([]);

    // The delayed address still signs in.
    delays = [];
    signedIn(await login(pc, member.username, TEMP, { ip: club }));
    expect(delays.length).toBe(1);

    // And operator sign-ins from that address are not delayed by it.
    delays = [];
    const operator = await api.createOperator();
    const reply = await api.request('POST', '/auth/login', {
      body: { username: operator.username, password: PASSWORD },
      headers: { 'x-forwarded-for': club },
    });
    expect(reply.status, reply.text).toBe(200);
    expect(delays).toEqual([]);
  });

  it('rule-10 operator and member tries of the same name and address do not count for each other', async () => {
    const { pc } = await livePc();
    const operator = await api.createOperator();
    const member = await readyMember(pc.branch.id, operator.username);
    const operatorLogin = (password: string) =>
      api.request('POST', '/auth/login', {
        body: { username: operator.username, password },
        headers: { 'x-forwarded-for': pc.ip },
      });
    await fail(pc, member.username);
    const staff = await operatorLogin(PASSWORD);
    expect(staff.status, staff.text).toBe(200);
    await passTime(16 * 60);
    for (let i = 0; i < 5; i += 1) expect((await operatorLogin(WRONG)).status).toBe(401);
    expect((await operatorLogin(PASSWORD)).status).toBe(429);
    signedIn(await login(pc, member.username));
  });
});

// ------------------------------------------------------------------ the live socket

describe("/client routes are served only while the PC's socket is live with the token's boot id", () => {
  it('rule-11 without a socket every operation answers station_offline and changes nothing', async () => {
    const pc = await newPc();
    const member = await readyMember(pc.branch.id);
    const before = await guests();
    for (const [path, call] of OPERATIONS) {
      const reply = await call(pc, member);
      expect(outcome(reply), `${path} ${reply.text}`).toEqual([409, 'station_offline']);
    }
    expect(await sessionsOf(member.id)).toEqual([]);
    expect(await guests()).toBe(before);
  });

  it('rule-11 after the socket closed the routes are refused, and a sign-out ends nothing', async () => {
    const { pc, host } = await livePc();
    const id = signedIn(await guest(pc));
    await host.close();
    expect(outcome(await me(pc))).toEqual([409, 'station_offline']);
    expect(outcome(await logout(pc, id))).toEqual([409, 'station_offline']);
    expect((await sessionRow(id))?.status).not.toBe('ended');
  });

  it('rule-10 a token of another boot id than the live socket answers duplicate_device and flags the seat', async () => {
    const pc = await newPc();
    // Made before the first PC connects: afterwards a token of another boot is refused at issue.
    const second = await rebooted(pc);
    await connect(pc);
    const member = await readyMember(pc.branch.id);
    const id = signedIn(await login(pc, member.username));
    const other = await readyMember(pc.branch.id);
    for (const [path, call] of OPERATIONS) {
      await api.query('UPDATE devices SET duplicate_seen_at = NULL WHERE id = $1', [pc.id]);
      const reply = await call(second, other);
      expect(outcome(reply), `${path} ${reply.text}`).toEqual([409, 'duplicate_device']);
      const device = await one('SELECT duplicate_seen_at FROM devices WHERE id = $1', [pc.id]);
      expect(device?.duplicate_seen_at, path).not.toBeNull();
    }
    expect(outcome(await logout(second, id))).toEqual([409, 'duplicate_device']);
    expect(await sessionRow(id)).toMatchObject({ status: 'active' });
    expect(await sessionsOf(other.id)).toEqual([]);
  });
});

// ------------------------------------------------------------------ /client/me

describe('/client/me', () => {
  it('rule-01 answers the server time, and the session of this PC only', async () => {
    const { pc } = await livePc();
    const { pc: neighbour } = await livePc(pc.branch);
    const empty = await me(pc);
    expect(empty.status, empty.text).toBe(200);
    expect(empty.json).not.toHaveProperty('session');
    const start = api.clock.now();
    const member = await readyMember(pc.branch.id);
    const id = signedIn(await login(pc, member.username));
    try {
      api.clock.set(new Date(start.getTime() + 300_000));
      const reply = await me(pc);
      expect(reply.json?.session).toMatchObject({
        sessionId: id,
        customerKind: 'member',
        displayName: member.displayName,
      });
      const now = (await one('SELECT now() AS t'))?.t as Date;
      expect(
        Math.abs(Date.parse(reply.json?.serverTime as string) - now.getTime()),
        "serverTime is the database's time, not the application clock",
      ).toBeLessThan(5_000);
    } finally {
      api.clock.set(start);
    }
    expect((await me(neighbour)).json).not.toHaveProperty('session');
  });

  it('rule-11 never includes a session with another boot id than the token', async () => {
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    await sit(pc, member.id, { bootId: randomUUID() });
    const reply = await me(pc);
    expect(reply.status, reply.text).toBe(200);
    expect(reply.json).not.toHaveProperty('session');
  });

  it('rule-11 with an old token after a reboot shows no session', async () => {
    const { pc, host } = await livePc();
    const id = signedIn(await guest(pc));
    await host.close();
    const offline = await me(pc);
    expect(outcome(offline)).toEqual([409, 'station_offline']);
    const fresh = await rebooted(pc);
    const again = await connect(fresh);
    expect(again.lastSession()).toBeUndefined();
    const old = await me(pc);
    expect(outcome(old)).toEqual([409, 'duplicate_device']);
    expect(old.text).not.toContain(id);
    expect((await me(fresh)).json).not.toHaveProperty('session');
    expect(await sessionRow(id)).toMatchObject({ status: 'ended', end_reason: 'pc_rebooted' });
  });
});

// ------------------------------------------------------------------ disable and reset

const STARTS = ['login', 'change-password'] as const;

async function starting(kind: (typeof STARTS)[number], branchId: string) {
  const member = kind === 'login' ? await readyMember(branchId) : await newMember(branchId);
  const start = (pc: Pc) =>
    kind === 'login' ? login(pc, member.username) : change(pc, member.username);
  return { member, start };
}

describe('every session start checks the member again under a lock on the customer row', () => {
  for (const kind of STARTS) {
    it(`rule-11 ${kind}: a disable that commits after the password was checked starts no session`, async () => {
      const { pc } = await livePc();
      const { member, start } = await starting(kind, pc.branch.id);
      const { reply, waited } = await holding('customers', member.id, async (run) => {
        const reply = start(pc);
        const waited = await queued(1, reply);
        await run(`UPDATE customers SET status = 'disabled' WHERE id = $1`, [member.id]);
        return { reply, waited };
      });
      const answer = await reply;
      expect(waited, `the start waits for the customer row: ${answer.text}`).toBe(true);
      expect(answer.status, answer.text).not.toBe(200);
      expect(answer.json?.code).toBe('invalid_credentials');
      expect(await sessionsOf(member.id)).toEqual([]);
    });

    it(`rule-11 ${kind}: a password reset that commits after the check gives invalid_credentials`, async () => {
      const { pc } = await livePc();
      const { member, start } = await starting(kind, pc.branch.id);
      const reset = await hash(TEMP2, ARGON);
      const { reply, waited } = await holding('customers', member.id, async (run) => {
        const reply = start(pc);
        const waited = await queued(1, reply);
        await run(
          `UPDATE customers SET password_hash = $2, must_change_password = true,
                  version = version + 1 WHERE id = $1`,
          [member.id, reset],
        );
        return { reply, waited };
      });
      const answer = await reply;
      expect(waited, `the start waits for the customer row: ${answer.text}`).toBe(true);
      expect(outcome(answer)).toEqual([401, 'invalid_credentials']);
      expect(await sessionsOf(member.id)).toEqual([]);
      // Change-password never overwrites a reset by staff.
      expect(await customer(member.id)).toMatchObject({
        password_hash: reset,
        must_change_password: true,
      });
    });

    for (const [how, act, reason] of [
      ['a disable', disable, 'member_disabled'],
      ['a password reset', resetPassword, 'password_reset'],
    ] as const) {
      it(`rule-11 ${kind} at the same moment as ${how} through the API leaves no open session`, async () => {
        const { pc } = await livePc();
        for (const offset of [0, 10, 20, 30, 45, 60, 90]) {
          const { member, start } = await starting(kind, pc.branch.id);
          // `act` reads the version first: a change-password that got in earlier can make it stale.
          const version = await versionOf('customers', member.id);
          const attempt = start(pc);
          await sleep(offset);
          let done = await act(member);
          const answer = await attempt;
          if (done.status === 409) done = await act(member);
          expect(done.status, `${offset} ms (was ${version}): ${done.text}`).toBe(200);
          expect([200, 401], `${offset} ms: ${answer.text}`).toContain(answer.status);
          expect(await openOf('customer_id', member.id), `${offset} ms`).toEqual([]);
          if (answer.status === 200) {
            expect(await sessionRow(answer.json?.sessionId as string)).toMatchObject({
              status: 'ended',
              end_reason: reason,
            });
          }
          if (reason === 'password_reset') {
            expect((await customer(member.id))?.must_change_password, `${offset} ms`).toBe(true);
            expect(outcome(await login(pc, member.username, NEW))).toEqual([
              401,
              'invalid_credentials',
            ]);
          }
        }
      });
    }
  }
});

// ------------------------------------------------------------------ a new boot id

describe('a sign-in racing with an authenticate of a new boot id', () => {
  /** A connected PC, and the token of its next start, made while no socket is live. */
  async function beforeReboot(): Promise<{ pc: Pc; fresh: Pc; host: Host }> {
    const pc = await newPc();
    const fresh = await rebooted(pc);
    return { pc, fresh, host: await connect(pc) };
  }

  /** No open session of the seat with the old id, and the new start is shown none. */
  async function nothingLeft(pc: Pc, next: Host, answer: ApiReply): Promise<void> {
    await next.wait('host.authenticated');
    await next.seat();
    await sleep(700);
    const open = await openOf('station_id', pc.stationId);
    expect(
      open.filter((s) => s.boot_id === pc.bootId),
      `sign-in answered ${answer.status} ${answer.text}`,
    ).toEqual([]);
    expect(next.lastSession()).toBeUndefined();
  }

  it('rule-11 order sign-in first: it holds the PC row, then the new boot ends what it started', async () => {
    const { pc, fresh, host } = await beforeReboot();
    const member = await readyMember(pc.branch.id);
    const run = await holding('customers', member.id, async () => {
      const reply = login(pc, member.username);
      const waited = await queued(1, reply);
      await host.close();
      const next = await Host.open();
      next.send(authenticate(fresh));
      await queued(2, reply);
      return { reply, next, waited };
    });
    const answer = await run.reply;
    expect(run.waited, `the sign-in waits for the customer row: ${answer.text}`).toBe(true);
    await nothingLeft(pc, run.next, answer);
  });

  it('rule-11 order authenticate first: the sign-in queued behind it starts nothing', async () => {
    const { pc, fresh, host } = await beforeReboot();
    const member = await readyMember(pc.branch.id);
    const run = await holding('devices', pc.id, async () => {
      await host.close();
      const next = await Host.open();
      next.send(authenticate(fresh));
      await queued(1, next.wait('host.authenticated'));
      const reply = login(pc, member.username);
      await queued(2, reply);
      return { reply, next };
    });
    const answer = await run.reply;
    expect(answer.status, answer.text).toBe(409);
    expect(['station_offline', 'duplicate_device']).toContain(answer.json?.code);
    await nothingLeft(pc, run.next, answer);
    expect(await sessionsOf(member.id)).toEqual([]);
  });

  it('rule-11 the socket goes and the new boot arrives while the sign-in waits for the PC row', async () => {
    const { pc, fresh, host } = await beforeReboot();
    const member = await readyMember(pc.branch.id);
    const run = await holding('devices', pc.id, async () => {
      const reply = login(pc, member.username);
      const waited = await queued(1, reply);
      await host.close();
      const next = await Host.open();
      next.send(authenticate(fresh));
      await queued(2, reply);
      return { reply, next, waited };
    });
    const answer = await run.reply;
    expect(run.waited, `the sign-in locks the PC row: ${answer.text}`).toBe(true);
    expect(answer.status, `the socket was checked under the lock: ${answer.text}`).toBe(409);
    await nothingLeft(pc, run.next, answer);
  });
});

// ------------------------------------------------------------------ block, remove, replace, retire

/** Every open session is on a seat in use, whose PC is active and started it. */
async function noStraySession(...seats: Pc[]): Promise<void> {
  const open = await api.query(
    `SELECT s.id, s.boot_id, st.id AS station_id, st.retired, d.id AS device_id, d.status
     FROM sessions s JOIN stations st ON st.id = s.station_id
     LEFT JOIN hosts h ON h.station_id = st.id LEFT JOIN devices d ON d.id = h.device_id
     WHERE s.status <> 'ended' AND st.id = ANY($1::uuid[])`,
    [seats.map((p) => p.stationId)],
  );
  for (const session of open) {
    expect(session).toMatchObject({ retired: false, status: 'active' });
    const started = seats.find((p) => p.bootId === session.boot_id);
    expect(session.device_id, 'the seat still has the PC that started the session').toBe(
      started?.id,
    );
  }
}

describe('a session start at the same moment as a block, a remove, a replace or a retire', () => {
  for (const action of ['block', 'remove'] as const) {
    it(`rule-11 ${action}, order sign-in first: the session it started is ended`, async () => {
      const { pc } = await livePc();
      const member = await readyMember(pc.branch.id);
      const run = await holding('customers', member.id, async () => {
        const reply = login(pc, member.username);
        const waited = await queued(1, reply);
        const acting = deviceAct(pc, action);
        await queued(2, acting);
        return { reply, acting, waited };
      });
      const [answer, done] = [await run.reply, await run.acting];
      expect(run.waited, `the sign-in waits for the customer row: ${answer.text}`).toBe(true);
      expect(done.status, done.text).toBe(200);
      expect(answer.status, answer.text).toBe(200);
      expect(await openOf('station_id', pc.stationId)).toEqual([]);
    });

    it(`rule-11 ${action}, order ${action} first: the sign-in queued behind it starts nothing`, async () => {
      const { pc } = await livePc();
      const member = await readyMember(pc.branch.id);
      const run = await holding('devices', pc.id, async () => {
        const acting = deviceAct(pc, action);
        const first = await queued(1, acting);
        const reply = login(pc, member.username);
        const waited = await queued(2, reply);
        return { reply, acting, first, waited };
      });
      const [answer, done] = [await run.reply, await run.acting];
      expect(run.first, 'the action waits for the PC row').toBe(true);
      expect(run.waited, `the sign-in locks the PC row: ${answer.text}`).toBe(true);
      expect(done.status, done.text).toBe(200);
      expect(answer.status, answer.text).not.toBe(200);
      expect(await sessionsOf(member.id)).toEqual([]);
    });
  }

  for (const at of ['old', 'spare'] as const) {
    for (const order of ['sign-in first', 'replace first'] as const) {
      it(`rule-11 replace with a sign-in at the ${at} PC, order ${order}, leaves no stray session`, async () => {
        const { pc: old } = await livePc();
        const { pc: spare } = await livePc(old.branch);
        const pc = at === 'old' ? old : spare;
        const member = await readyMember(old.branch.id);
        const replace = () => deviceAct(spare, 'replace', { stationId: old.stationId });
        const held =
          order === 'sign-in first'
            ? (['customers', member.id] as const)
            : (['devices', pc.id] as const);
        const run = await holding(held[0], held[1], async () => {
          if (order === 'sign-in first') {
            const reply = login(pc, member.username);
            const waited = await queued(1, reply);
            const acting = replace();
            await queued(2, acting);
            return { reply, acting, waited };
          }
          const acting = replace();
          await queued(1, acting);
          const reply = login(pc, member.username);
          const waited = await queued(2, reply);
          return { reply, acting, waited };
        });
        const [answer, done] = [await run.reply, await run.acting];
        expect(run.waited, `the sign-in waited its turn: ${answer.text}`).toBe(true);
        expect([200, 401, 403, 409], answer.text).toContain(answer.status);
        expect([200, 409], done.text).toContain(done.status);
        if (order === 'sign-in first') {
          expect(answer.status, answer.text).toBe(200);
          expect(outcome(done)).toEqual([409, 'station_in_use']);
        } else {
          expect(done.status, done.text).toBe(200);
          // The spare may be given the old seat at once; noStraySession checks that case.
          if (at === 'old') expect(answer.status, answer.text).not.toBe(200);
          expect([200, 401, 403, 409], answer.text).toContain(answer.status);
        }
        await noStraySession(old, spare);
      });
    }
  }

  for (const [what, sql, code] of [
    ['retired', 'UPDATE stations SET retired = true WHERE id = $1', undefined],
    ['without its PC', 'DELETE FROM hosts WHERE station_id = $1', undefined],
    [
      'in maintenance',
      `UPDATE stations SET service_state = 'maintenance' WHERE id = $1`,
      'station_unavailable',
    ],
  ] as const) {
    it(`rule-11 the station is locked and read again: ${what} while the start waits, so nothing starts`, async () => {
      const { pc } = await livePc();
      const member = await readyMember(pc.branch.id);
      const run = await holding('stations', pc.stationId, async (exec) => {
        const reply = login(pc, member.username);
        const waited = await queued(1, reply);
        await exec(sql, [pc.stationId]);
        return { reply, waited };
      });
      const answer = await run.reply;
      expect(run.waited, `the start waits for the station row: ${answer.text}`).toBe(true);
      expect(answer.status, answer.text).not.toBe(200);
      if (code !== undefined) expect(answer.json?.code).toBe(code);
      expect(await sessionsOf(member.id)).toEqual([]);
    });
  }

  it('rule-11 block, remove and replace at various moments of a sign-in leave no stray session', async () => {
    const branch = await newBranch();
    for (const action of ['block', 'remove', 'replace'] as const) {
      for (const offset of [-20, 0, 15, 30, 45, 70]) {
        const { pc } = await livePc(branch);
        const { pc: spare } = await livePc(branch);
        const member = await readyMember(branch.id);
        const act = () =>
          action === 'replace'
            ? deviceAct(spare, 'replace', { stationId: pc.stationId })
            : deviceAct(pc, action);
        const [answer, done] = await Promise.all([
          sleep(Math.max(0, -offset)).then(() => login(pc, member.username)),
          sleep(Math.max(0, offset)).then(act),
        ]);
        expect([200, 401, 403, 409], `${action} ${offset}: ${answer.text}`).toContain(
          answer.status,
        );
        expect([200, 409], `${action} ${offset}: ${done.text}`).toContain(done.status);
        await noStraySession(pc, spare);
      }
    }
  });

  it('rule-11 retire, order sign-in first: the retire is refused and the session stays', async () => {
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    const run = await holding('customers', member.id, async () => {
      const reply = login(pc, member.username);
      const waited = await queued(1, reply);
      const acting = retire(pc.branch.id, pc.stationId);
      await queued(2, acting);
      return { reply, acting, waited };
    });
    const [answer, done] = [await run.reply, await run.acting];
    expect(run.waited, `the sign-in waits for the customer row: ${answer.text}`).toBe(true);
    expect(answer.status, answer.text).toBe(200);
    expect(done.status, done.text).toBe(409);
    expect((await one('SELECT retired FROM stations WHERE id = $1', [pc.stationId]))?.retired).toBe(
      false,
    );
    await noStraySession(pc);
  });

  it('rule-11 retire, order retire first: a sign-in afterwards starts nothing', async () => {
    const { pc } = await livePc();
    const member = await readyMember(pc.branch.id);
    expect((await deviceAct(pc, 'remove')).status).toBe(200);
    // Removing the PC retires its seat; a seat that has a PC cannot be retired on its own.
    expect((await one('SELECT retired FROM stations WHERE id = $1', [pc.stationId]))?.retired).toBe(
      true,
    );
    expect(outcome(await login(pc, member.username))).toEqual([403, 'device_removed']);
    expect(await sessionsOf(member.id)).toEqual([]);
  });

  it('rule-10 retiring a station with an open session is refused, whoever asks', async () => {
    const branch = await newBranch();
    // A seat without a PC, so that only the session stands in the way.
    const station = await one(
      `INSERT INTO stations (id, branch_id, number, name)
       VALUES (uuidv7(), $1, 900, 'No PC') RETURNING id`,
      [branch.id],
    );
    const stationId = station?.id as string;
    const member = await readyMember(branch.id);
    const session = await one(
      `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
       VALUES (uuidv7(), $1, $2, $3, 'pc', uuidv7()) RETURNING id`,
      [branch.id, stationId, member.id],
    );
    const lacking = await api.signedInOperator({
      assignments: [{ permissions: ['hosts.view'], branchId: branch.id }],
    });
    const stranger = await api.signedInOperator({
      assignments: [{ permissions: ['hosts.manage'], branchId: await api.createBranch() }],
    });
    expect((await retire(branch.id, stationId, lacking)).status).toBe(403);
    expect((await retire(branch.id, stationId, stranger)).status).toBe(404);
    const reply = await retire(branch.id, stationId);
    expect(outcome(reply)).toEqual([409, 'station_in_use']);
    expect((await one('SELECT retired FROM stations WHERE id = $1', [stationId]))?.retired).toBe(
      false,
    );
    expect((await sessionRow(session?.id as string))?.status).toBe('active');
  });
});

// ------------------------------------------------------------------ secrets

describe('no password or token is written down', () => {
  it('rule-10 neither the log nor any table holds a password, and the log holds no PC token', async () => {
    const secrets = {
      temporary: 'fake-secret-temp-Qx81',
      chosen: 'fake-secret-new-Vb27',
      wrong: 'fake-secret-wrong-Lm56',
    };
    const { pc } = await livePc();
    const created = await api.request('POST', '/customers', {
      token: manager.token,
      body: {
        username: 'p11-secret-member',
        displayName: 'Quiet Member',
        temporaryPassword: secrets.temporary,
        consent: true,
        homeBranchId: pc.branch.id,
      },
    });
    expect(created.status, created.text).toBe(201);
    const replies = [
      await login(pc, 'p11-secret-member', secrets.wrong),
      await login(pc, 'p11-secret-member', secrets.temporary),
      await change(pc, 'p11-secret-member', secrets.temporary, secrets.chosen),
    ];
    expect(replies.map((r) => r.status)).toEqual([401, 403, 200]);
    expect((await logout(pc, replies[2]!.json?.sessionId as string)).status).toBe(204);
    replies.push(await login(pc, 'p11-secret-member', secrets.chosen));
    expect(replies[3]!.status).toBe(200);
    // A body that is refused is not echoed either.
    replies.push(
      await client(pc, 'POST', '/client/login', {
        username: 'p11-secret-member',
        password: secrets.chosen,
        extra: true,
      }),
    );

    const text = replies.map((r) => r.text).join('\n');
    for (const value of [...Object.values(secrets), '$argon2']) expect(text).not.toContain(value);
    // The whole run of this file, at debug level.
    for (const value of [...Object.values(secrets), TEMP, TEMP2, NEW, WRONG, '$argon2id']) {
      expect(api.capture.text.includes(value), `the log holds ${value}`).toBe(false);
    }
    for (const value of tokens) {
      expect(api.capture.text.includes(value), 'the log holds a PC token').toBe(false);
    }
    const tables = await api.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    for (const { table_name: table } of tables) {
      for (const value of [...Object.values(secrets), pc.token]) {
        const found = await one(
          `SELECT count(*)::int AS n FROM "${table as string}" t WHERE position($1 IN t::text) > 0`,
          [value],
        );
        expect(found?.n, `${table as string} holds a password or token`).toBe(0);
      }
    }
  });
});
