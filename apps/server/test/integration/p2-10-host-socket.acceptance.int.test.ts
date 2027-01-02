// Acceptance tests of P2-10 (PC connection, heartbeat and limits), written from its criteria, the
// contract and ADRs 0023, 0024 and 0027, not from the builder's code. One live connection per PC and
// boot ids (P2-38) and the seat state and settings sent to the PC (P2-39) are not built, so nothing
// here expects them.
//
// Real sockets on 127.0.0.1. Two servers: `proxied` trusts one proxy, so each test has an address of
// its own; `direct` trusts none and keeps every limit at its default.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { HOST_SOCKET_CLOSE, HOST_SOCKET_LIMITS, HOST_SOCKET_PATH } from '@club/contracts';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { SocketClient } from '../socket-client.js';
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

function matches(def: string, value: unknown): void {
  const validate = ajv.getSchema(`${eventsId}#/$defs/${def}`) as ValidateFunction;
  expect(validate(value) ? [] : validate.errors, `${def}: ${JSON.stringify(value)}`).toEqual([]);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Frame {
  readonly type: string;
  readonly data: Record<string, unknown>;
}

const sockets = new Set<WebSocket>();

class Host {
  readonly frames: Frame[] = [];
  closeCode: number | undefined;
  closedAt = 0;
  readonly closed: Promise<number>;

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (data) => {
      this.frames.push(JSON.parse((data as Buffer).toString('utf8')) as Frame);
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

  static open(server: Server, ip?: string): Promise<Host> {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}${HOST_SOCKET_PATH}`, {
      ...(ip === undefined ? {} : { headers: { 'x-forwarded-for': ip } }),
    });
    const host = new Host(socket);
    sockets.add(socket);
    return new Promise((resolve, reject) => {
      socket.once('open', () => resolve(host));
      socket.once('unexpected-response', (_req, res) => {
        reject(new Error(`upgrade ${res.statusCode}`));
        socket.terminate();
      });
      socket.once('error', reject);
    });
  }

  send(message: unknown): void {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  find(type: string, from = 0): Frame | undefined {
    return this.frames.slice(from).find((f) => f.type === type);
  }

  /** The first frame of the type at or after `from`; throws when the socket closes without one. */
  async wait(type: string, from = 0, ms = 8_000): Promise<Frame> {
    const until = Date.now() + ms;
    for (;;) {
      const found = this.find(type, from);
      if (found) return found;
      if (this.closeCode !== undefined) {
        throw new Error(`closed ${this.closeCode} before ${type}: ${JSON.stringify(this.frames)}`);
      }
      if (Date.now() > until) throw new Error(`no ${type}: ${JSON.stringify(this.frames)}`);
      await sleep(10);
    }
  }

  /** The close code, or 'open' when still open after `ms`. */
  async closeWithin(ms: number): Promise<number | 'open'> {
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      this.closed,
      new Promise<'open'>((resolve) => (timer = setTimeout(() => resolve('open'), ms))),
    ]);
    clearTimeout(timer);
    return result;
  }

  get errorCode(): unknown {
    return this.find('connection.error')?.data.code;
  }

  close(): void {
    this.socket.terminate();
  }
}

interface Pc {
  readonly id: string;
  readonly stationId: string;
  readonly mac: string;
  readonly bootId: string;
  token: string;
}

interface Branch {
  readonly id: string;
  readonly key: string;
  readonly codeId: string;
  readonly setupCode: string;
}

let macs = 0;
let addresses = 0;
const nextIp = (): string => {
  const n = ++addresses;
  return `10.20.${n >> 8}.${n & 255}`;
};

class Server {
  private constructor(
    readonly api: ApiHarness,
    public manager: SignedIn,
  ) {}

  static async start(options: Parameters<typeof ApiHarness.start>[0]): Promise<Server> {
    const api = await ApiHarness.start(options);
    await api.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
    const manager = await api.signedInOperator({
      assignments: [{ permissions: ['devices.manage', 'hosts.view'] }],
    });
    return new Server(api, manager);
  }

  get port(): number {
    return addressOf(this.api.app).port;
  }

  async branch(): Promise<Branch> {
    const id = await this.api.createBranch();
    const reply = await this.api.request('POST', `/branches/${id}/setup-codes`, {
      token: this.manager.token,
    });
    expect(reply.status, reply.text).toBe(201);
    const setupCode = reply.json?.setupCode as string;
    return { id, setupCode, codeId: reply.json?.id as string, key: setupCode.split(':').pop()! };
  }

  async token(branch: Branch, mac: string, bootId: string): Promise<string> {
    const reply = await this.api.request('POST', '/devices/token', {
      body: { setupKey: branch.key, macAddress: mac, bootId, clientVersion: '1.0.0' },
    });
    expect(reply.status, reply.text).toBe(200);
    return reply.json?.accessToken as string;
  }

  async pc(branch: Branch): Promise<Pc> {
    const n = ++macs;
    const mac = `02:cc:00:00:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
    const added = await this.api.request('POST', '/devices/hello', {
      body: { setupKey: branch.key, macAddress: mac, clientVersion: '1.0.0' },
    });
    expect(added.status, added.text).toBe(200);
    const bootId = randomUUID();
    return {
      mac,
      bootId,
      id: added.json?.deviceId as string,
      stationId: added.json?.stationId as string,
      token: await this.token(branch, mac, bootId),
    };
  }

  async pcs(branch: Branch, count: number): Promise<Pc[]> {
    const all: Pc[] = [];
    while (all.length < count) {
      const batch = Math.min(10, count - all.length);
      all.push(...(await Promise.all(Array.from({ length: batch }, () => this.pc(branch)))));
    }
    return all;
  }

  async device(id: string) {
    const [row] = await this.api.query(
      `SELECT status, version, computer_name, host(ip_address) AS ip, client_version, last_seen_at,
              abs(extract(epoch FROM now() - last_seen_at))::float AS age
       FROM devices WHERE id = $1`,
      [id],
    );
    return row as {
      status: string;
      version: number;
      computer_name: string | null;
      ip: string | null;
      client_version: string | null;
      last_seen_at: Date | null;
      age: number | null;
    };
  }

  async act(branch: Branch, device: string, action: string, extra: object = {}) {
    const reply = await this.api.request(
      'POST',
      `/branches/${branch.id}/devices/${device}/${action}`,
      {
        token: this.manager.token,
        body: { version: (await this.device(device)).version, ...extra },
      },
    );
    expect(reply.status, reply.text).toBe(200);
  }
}

const authenticate = (pc: Pc, over: object = {}) => ({
  type: 'authenticate',
  accessToken: pc.token,
  bootId: pc.bootId,
  clientVersion: '1.0.0',
  ...over,
});

const heartbeat = (pc: Pc, over: object = {}) => ({
  type: 'heartbeat',
  bootId: pc.bootId,
  clientVersion: '1.0.0',
  ...over,
});

async function connect(server: Server, pc: Pc, ip?: string): Promise<Host> {
  const host = await Host.open(server, ip);
  host.send(authenticate(pc));
  await host.wait('host.authenticated');
  return host;
}

/** Sends a heartbeat and waits for its answer: the server has then handled all sent before it. */
async function beat(host: Host, pc: Pc, over: object = {}): Promise<Frame> {
  const from = host.frames.length;
  host.send(heartbeat(pc, over));
  return host.wait('connection.heartbeat', from);
}

/** The server's refusal: the `connection.error` code and the close code. */
async function refusal(host: Host, ms = 8_000): Promise<[unknown, number | 'open']> {
  const code = await host.closeWithin(ms);
  return [host.errorCode, code];
}

async function send(server: Server, message: unknown, ip = nextIp()) {
  const host = await Host.open(server, ip);
  host.send(message);
  return refusal(host);
}

const UNAUTHENTICATED = ['unauthenticated', HOST_SOCKET_CLOSE.unauthenticated];

let proxied: Server;
let direct: Server;
let floor: Branch;
let idle: {
  pcs: Pc[];
  silent: Host;
  unheard: Host;
  beating: Host;
  from: number;
};

beforeAll(async () => {
  proxied = await Server.start({
    authEnv: { TRUST_PROXY: '1' },
    pcConfig: { requestBurst: 100_000, maxNewPerBranch: 2_000 },
  });
  direct = await Server.start({ pcConfig: { minClientVersion: '1.0.0' } });
  floor = await proxied.branch();
}, 120_000);

afterAll(async () => {
  await proxied?.api.close();
  await direct?.api.close();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const socket of sockets) socket.terminate();
  sockets.clear();
});

describe('only a valid device token gets a connection', () => {
  it('rule-10 accepts a device token and answers as the contract says', async () => {
    const pc = await proxied.pc(floor);
    const host = await Host.open(proxied, nextIp());
    host.send(authenticate(pc));
    const answer = await host.wait('host.authenticated');
    matches('HostAuthenticatedEvent', answer);
    expect(answer.data.heartbeatIntervalSeconds).toBe(10);
    matches('ConnectionHeartbeatEvent', await beat(host, pc));
  });

  it('rule-10 refuses no token, a made-up one, a changed one and an operator token', async () => {
    const pc = await proxied.pc(floor);
    // Adding the PC (hello) already set it.
    const seen = (await proxied.device(pc.id)).last_seen_at;
    const last = pc.token.at(-5) === 'A' ? 'B' : 'A';
    const changed = `${pc.token.slice(0, -5)}${last}${pc.token.slice(-4)}`;
    for (const accessToken of ['not-a-token', changed, proxied.manager.token]) {
      expect(await send(proxied, authenticate(pc, { accessToken }))).toEqual(UNAUTHENTICATED);
    }
    const [, early] = await send(proxied, heartbeat(pc));
    expect(early).not.toBe('open');
    await sleep(1_500);
    expect((await proxied.device(pc.id)).last_seen_at).toEqual(seen);
  });

  it('rule-10 the manager socket refuses a device token', async () => {
    const pc = await proxied.pc(floor);
    const client = await SocketClient.open(proxied.port);
    const answer = await client.authenticate(pc.token);
    expect(answer).toMatchObject({ type: 'connection.error', data: { code: 'unauthenticated' } });
    client.socket.terminate();
  });

  it('rule-10 refuses an expired token', async () => {
    const pc = await proxied.pc(floor);
    const start = proxied.api.clock.now();
    try {
      proxied.api.clock.advance(601_000);
      expect(await send(proxied, authenticate(pc))).toEqual(UNAUTHENTICATED);
    } finally {
      proxied.api.clock.set(start);
    }
  });

  it('rule-10 closes a connection whose token ran out, and keeps one that authenticated again', async () => {
    const [old, fresh] = [await proxied.pc(floor), await proxied.pc(floor)];
    const stale = await connect(proxied, old, nextIp());
    const renewed = await connect(proxied, fresh, nextIp());
    const start = proxied.api.clock.now();
    try {
      proxied.api.clock.advance(540_000);
      fresh.token = await proxied.token(floor, fresh.mac, fresh.bootId);
      const from = renewed.frames.length;
      renewed.send(authenticate(fresh));
      await renewed.wait('host.authenticated', from);
      proxied.api.clock.advance(61_000);
      stale.send(heartbeat(old));
      expect(await refusal(stale)).toEqual(UNAUTHENTICATED);
      await beat(renewed, fresh);
    } finally {
      proxied.api.clock.set(start);
    }
  });

  it('rule-10 never lets a connection change to another PC', async () => {
    const [one, two] = [await proxied.pc(floor), await proxied.pc(floor)];
    const host = await connect(proxied, one, nextIp());
    const seen = (await proxied.device(two.id)).last_seen_at;
    host.send(authenticate(two));
    expect(await host.closeWithin(8_000)).not.toBe('open');
    await sleep(1_500);
    expect((await proxied.device(two.id)).last_seen_at).toEqual(seen);
  });

  it('rule-10 closes a connection that does not authenticate within 5 s', async () => {
    const host = await Host.open(proxied, nextIp());
    const opened = Date.now();
    expect(await refusal(host, 9_000)).toEqual(['timeout', HOST_SOCKET_CLOSE.timeout]);
    expect(Date.now() - opened).toBeGreaterThan(4_000);
  });

  it('rule-11 refuses a client below the minimum version with client_too_old', async () => {
    const pc = await direct.pc(await direct.branch());
    const host = await Host.open(direct);
    host.send(authenticate(pc, { clientVersion: '0.9.0' }));
    expect(await refusal(host)).toEqual(['client_too_old', HOST_SOCKET_CLOSE.clientTooOld]);
  });
});

describe('a revoked PC loses its connection', () => {
  const lost = async (host: Host, since: number, limit = 5_000) => {
    const code = await host.closeWithin(limit + 1_000);
    expect(code).not.toBe('open');
    expect(host.closedAt - since).toBeLessThan(limit);
    return code;
  };

  for (const [action, code] of [
    ['block', 'device_blocked'],
    ['remove', 'device_removed'],
  ] as const) {
    it(`rule-10 ${action}: closed within 5 s with ${code}, others stay, the token is dead`, async () => {
      const [gone, stays] = [await proxied.pc(floor), await proxied.pc(floor)];
      const host = await connect(proxied, gone, nextIp());
      const other = await connect(proxied, stays, nextIp());
      await beat(host, gone);
      const since = Date.now();
      await proxied.act(floor, gone.id, action);
      expect(await lost(host, since)).toBe(HOST_SOCKET_CLOSE.deviceRefused);
      expect(host.errorCode).toBe(code);
      await beat(other, stays);
      const [, again] = await send(proxied, authenticate(gone));
      expect(again).toBe(HOST_SOCKET_CLOSE.deviceRefused);
    });
  }

  it('rule-10 replace: the PC that lost its seat is closed within 5 s', async () => {
    const [old, spare] = [await proxied.pc(floor), await proxied.pc(floor)];
    const host = await connect(proxied, old, nextIp());
    const since = Date.now();
    await proxied.act(floor, spare.id, 'replace', { stationId: old.stationId });
    expect((await proxied.device(old.id)).status).not.toBe('active');
    await lost(host, since);
  });

  it('rule-10 blocked in the database by another process: closed within 5 s', async () => {
    const pc = await proxied.pc(floor);
    const host = await connect(proxied, pc, nextIp());
    const since = Date.now();
    await proxied.api.query(`UPDATE devices SET status = 'blocked' WHERE id = $1`, [pc.id]);
    expect(await lost(host, since)).toBe(HOST_SOCKET_CLOSE.deviceRefused);
  });

  it('rule-10 revoking a setup key closes its connections at once, and no others', async () => {
    const first = await proxied.branch();
    const second = await proxied.branch();
    const [a, b, c] = [await proxied.pc(first), await proxied.pc(first), await proxied.pc(second)];
    const hosts = [];
    for (const pc of [a, b, c]) hosts.push(await connect(proxied, pc, nextIp()));
    const since = Date.now();
    const revoked = await proxied.api.request(
      'POST',
      `/branches/${first.id}/setup-codes/${first.codeId}/revoke`,
      { token: proxied.manager.token },
    );
    expect(revoked.status, revoked.text).toBe(200);
    await lost(hosts[0]!, since, 1_000);
    await lost(hosts[1]!, since, 1_000);
    expect(hosts[0]!.errorCode).toBe('setup_key_invalid');
    await beat(hosts[2]!, c);
    const [, again] = await send(proxied, authenticate(a));
    expect(again).not.toBe('open');
  });

  it('rule-11 a block at the same moment as authenticate never leaves the connection open', async () => {
    for (let round = 0; round < 5; round += 1) {
      const pc = await proxied.pc(floor);
      const version = (await proxied.device(pc.id)).version;
      const host = await Host.open(proxied, nextIp());
      const blocking = proxied.api.request('POST', `/branches/${floor.id}/devices/${pc.id}/block`, {
        token: proxied.manager.token,
        body: { version },
      });
      host.send(authenticate(pc));
      expect((await blocking).status).toBe(200);
      expect(await host.closeWithin(6_000), `round ${round}`).not.toBe('open');
    }
  });

  it('checks revocation with one query per round, not one per PC', async () => {
    const branch = await proxied.branch();
    const pcs = await proxied.pcs(branch, 30);
    const spy = vi.spyOn(pg.Client.prototype, 'query');
    const countWith = async (some: Pc[]) => {
      const hosts = [];
      for (const pc of some) hosts.push(await connect(proxied, pc, nextIp()));
      await sleep(500);
      spy.mockClear();
      await sleep(12_000);
      const texts = (spy.mock.calls as unknown as unknown[][]).map(([q]) =>
        typeof q === 'string' ? q : ((q as { text?: string }).text ?? ''),
      );
      hosts.forEach((h) => h.close());
      await sleep(500);
      return texts.filter((t) => /\bdevices\b|setup_keys/i.test(t)).length;
    };
    const one = await countWith(pcs.slice(0, 1));
    const thirty = await countWith(pcs);
    expect(one, 'revocation is looked at while a PC is connected').toBeGreaterThan(0);
    expect(thirty).toBeLessThanOrEqual(one + 3);
  });
});

describe('heartbeat', () => {
  it('rule-1 stores name, IP, client version and the server time, without a new version', async () => {
    const pc = await proxied.pc(floor);
    const before = await proxied.device(pc.id);
    const ip = nextIp();
    const host = await connect(proxied, pc, ip);
    await proxied.api.query(
      `UPDATE devices SET last_seen_at = now() - interval '1 day' WHERE id = $1`,
      [pc.id],
    );
    const start = proxied.api.clock.now();
    try {
      // The application clock is ahead; the stored time is the database's (ADR 0024).
      proxied.api.clock.advance(300_000);
      await beat(host, pc, { computerName: 'PC-RENAMED', clientVersion: '2.3.4' });
    } finally {
      proxied.api.clock.set(start);
    }
    await vi.waitFor(async () => {
      const after = await proxied.device(pc.id);
      expect(after).toMatchObject({ computer_name: 'PC-RENAMED', ip, client_version: '2.3.4' });
      expect(after.age).toBeLessThan(10);
      expect(after.version).toBe(before.version);
    });
  });

  it('rule-1 every heartbeat moves last_seen_at, and one without a name keeps the name', async () => {
    const pc = await proxied.pc(floor);
    const host = await connect(proxied, pc, nextIp());
    await beat(host, pc, { computerName: 'PC-07' });
    // Reports are written shortly after the answer, not with it.
    await vi.waitFor(
      async () => expect((await proxied.device(pc.id)).computer_name).toBe('PC-07'),
      { timeout: 5_000 },
    );
    const first = (await proxied.device(pc.id)).last_seen_at!;
    await sleep(HOST_SOCKET_LIMITS.heartbeatIntervalSeconds * 1_000);
    await beat(host, pc);
    await vi.waitFor(
      async () => {
        const after = await proxied.device(pc.id);
        expect(after.last_seen_at!.getTime() - first.getTime()).toBeGreaterThan(9_000);
        expect(after.computer_name).toBe('PC-07');
      },
      { timeout: 5_000 },
    );
  });

  it('rule-1 takes no time from the PC', async () => {
    const pc = await proxied.pc(floor);
    const host = await connect(proxied, pc, nextIp());
    host.send(heartbeat(pc, { time: '2001-01-01T00:00:00.000Z' }));
    expect(await refusal(host)).toEqual(['bad_message', HOST_SOCKET_CLOSE.badMessage]);
    const row = await proxied.device(pc.id);
    expect(row.age ?? 0).toBeLessThan(10);
  });

  it('rule-11 silence for 30 s closes the connection; a PC that beats every 10 s stays', async () => {
    const pcs = [await proxied.pc(floor), await proxied.pc(floor)];
    const silent = await connect(proxied, pcs[0]!, nextIp());
    const beating = await connect(proxied, pcs[1]!, nextIp());
    const from = Date.now();
    idle = { pcs, silent, unheard: silent, beating, from };
    for (let i = 0; i < 4; i += 1) {
      await sleep(10_000);
      await beat(beating, pcs[1]!);
    }
    expect(idle.silent.closeCode).toBeDefined();
    expect(idle.silent.closedAt - from).toBeGreaterThan(29_000);
    expect(idle.silent.closedAt - from).toBeLessThan(36_000);
    expect(beating.closeCode).toBeUndefined();
  });
});

/** Every row of every table a PC could try to reach, without the columns it reports about itself. */
async function snapshot(server: Server) {
  const tables = ['stations', 'hosts', 'sessions', 'session_events', 'customers', 'setup_keys'];
  const rows: Record<string, unknown[]> = {};
  for (const table of tables) {
    rows[table] = await server.api.query(
      `SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`,
    );
  }
  rows.devices = await server.api.query(
    `SELECT id, branch_id, mac_address, status, version, duplicate_seen_at FROM devices ORDER BY id`,
  );
  return rows;
}

describe('a PC can change only what it reports about itself', () => {
  async function seated(branch: Branch, pc: Pc): Promise<string> {
    const [customer] = await proxied.api.query(
      `INSERT INTO customers (id, home_branch_id, kind, display_name)
       VALUES (uuidv7(), $1, 'guest', 'Guest') RETURNING id`,
      [branch.id],
    );
    const [session] = await proxied.api.query(
      `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
       VALUES (uuidv7(), $1, $2, $3, 'pc', $4) RETURNING id`,
      [branch.id, pc.stationId, customer?.id, pc.bootId],
    );
    return session?.id as string;
  }

  it('rule-10 messages about other PCs, sessions and commands change nothing', async () => {
    const branch = await proxied.branch();
    const [mine, victim] = [await proxied.pc(branch), await proxied.pc(branch)];
    const session = await seated(branch, victim);
    const host = await connect(proxied, mine, nextIp());
    const before = await snapshot(proxied);
    const seen = (await proxied.device(victim.id)).last_seen_at;
    host.send({ type: 'command_result', commandId: randomUUID(), outcome: 'done' });
    host.send({ type: 'recovery_used' });
    host.send({ type: 'recovery_used', sessionId: session });
    await sleep(500);
    expect(await snapshot(proxied)).toEqual(before);
    expect((await proxied.device(victim.id)).last_seen_at).toEqual(seen);
  });

  it('rule-10 refuses a message that names another PC, or a type only the server sends', async () => {
    const branch = await proxied.branch();
    const [mine, victim] = [await proxied.pc(branch), await proxied.pc(branch)];
    const before = await snapshot(proxied);
    for (const message of [
      heartbeat(mine, { deviceId: victim.id }),
      heartbeat(mine, { stationId: victim.stationId }),
      { type: 'host.seat_state', data: { staffLocked: false, maintenance: false } },
      { type: 'subscribe', requestId: 'a', topics: [`branch:${branch.id}:map`] },
      '{',
      '[]',
      'null',
    ]) {
      const host = await connect(proxied, mine, nextIp());
      host.send(message);
      expect(await refusal(host), JSON.stringify(message)).toEqual([
        'bad_message',
        HOST_SOCKET_CLOSE.badMessage,
      ]);
    }
    expect(await snapshot(proxied)).toEqual(before);
  });

  it('rule-10 closes on a message over the size limit and on a flood of messages', async () => {
    const pc = await proxied.pc(floor);
    const big = await connect(proxied, pc, nextIp());
    big.send(`{"type":"heartbeat","pad":"${'x'.repeat(HOST_SOCKET_LIMITS.maxMessageBytes)}"}`);
    expect(await big.closeWithin(5_000)).toBe(HOST_SOCKET_CLOSE.messageTooBig);
    const flood = await connect(proxied, pc, nextIp());
    for (let i = 0; i < 100; i += 1) flood.send(heartbeat(pc));
    expect(await refusal(flood)).toEqual(['rate_limited', HOST_SOCKET_CLOSE.rateLimited]);
  });
});

describe('warnings of a PC', () => {
  const entry = (message: string) => ({ level: 'warning', message });
  const log = (...messages: string[]) => ({ type: 'log', entries: messages.map(entry) });
  const linesWith = (text: string) =>
    proxied.api.capture.lines.filter((line) => JSON.stringify(line).includes(text));

  it('writes a warning to the server log, with the PC it came from', async () => {
    const pc = await proxied.pc(floor);
    const host = await connect(proxied, pc, nextIp());
    host.send(log('pipe-name-taken-marker'));
    await beat(host, pc);
    await vi.waitFor(() => expect(linesWith('pipe-name-taken-marker')).toHaveLength(1));
    expect(JSON.stringify(linesWith('pipe-name-taken-marker')[0])).toContain(pc.id);
  });

  it('refuses more than 10 entries and more than 500 characters', async () => {
    const pc = await proxied.pc(floor);
    for (const message of [
      log(...Array.from({ length: 11 }, () => 'too-many-marker')),
      log(`too-long-marker ${'y '.repeat(300)}`),
    ]) {
      const host = await connect(proxied, pc, nextIp());
      host.send(message);
      expect(await refusal(host)).toEqual(['bad_message', HOST_SOCKET_CLOSE.badMessage]);
    }
    expect(linesWith('too-many-marker')).toEqual([]);
    expect(linesWith('too-long-marker')).toEqual([]);
  });

  it('limits how many lines a PC writes, also across reconnects', async () => {
    const pc = await proxied.pc(floor);
    const flood = async () => {
      const host = await connect(proxied, pc, nextIp());
      for (let i = 0; i < 15; i += 1) {
        host.send(log(...Array.from({ length: 10 }, () => 'flood-marker')));
      }
      await beat(host, pc);
      host.close();
    };
    await flood();
    const first = linesWith('flood-marker').length;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(150);
    await flood();
    expect(linesWith('flood-marker').length - first).toBeLessThan(10);
  });

  it('writes no token, setup key or setup code that a PC puts in a warning', async () => {
    const branch = await proxied.branch();
    const pc = await proxied.pc(branch);
    const host = await connect(proxied, pc, nextIp());
    host.send(
      log(
        `secret-marker token ${pc.token.slice(0, 480)}`,
        `secret-marker Authorization: Bearer ${pc.token.slice(0, 400)}`,
        `secret-marker code ${branch.setupCode}`,
        `secret-marker key=${branch.key}`,
        'secret-marker password=hunter2hunter2',
      ),
    );
    await beat(host, pc);
    await vi.waitFor(() => expect(linesWith('secret-marker')).toHaveLength(5));
    const text = proxied.api.capture.text;
    expect(text).not.toContain(pc.token.slice(0, 40));
    expect(text).not.toContain(pc.token.split('.')[2]!.slice(0, 20));
    expect(text).not.toContain(branch.key);
    expect(text).not.toContain('hunter2hunter2');
  });

  it('never writes the token of an authenticate to the log, accepted or refused', async () => {
    const pc = await proxied.pc(floor);
    await connect(proxied, pc, nextIp());
    await send(proxied, authenticate(pc, { extra: 1 }));
    await send(proxied, authenticate(pc, { accessToken: `${pc.token}x` }));
    expect(proxied.api.capture.text).not.toContain(pc.token.split('.')[2]);
  });
});

describe('limits of their own and the client address', () => {
  /** Unauthenticated sockets from one address until the server refuses one. */
  async function fill(server: Server, ip: (i: number) => string | undefined, count: number) {
    const hosts: Host[] = [];
    for (let i = 0; i < count; i += 1) hosts.push(await Host.open(server, ip(i)));
    await sleep(300);
    return hosts;
  }

  it('rule-10 limits unauthenticated connections per address; other addresses and managers still get in', async () => {
    const ip = nextIp();
    const max = HOST_SOCKET_LIMITS.maxUnauthenticatedSocketsPerAddress;
    const hosts = await fill(proxied, () => ip, max + 1);
    expect(hosts.slice(0, max).filter((h) => h.closeCode !== undefined)).toEqual([]);
    expect(await refusal(hosts[max]!)).toEqual(['unavailable', HOST_SOCKET_CLOSE.tryAgainLater]);
    await connect(proxied, await proxied.pc(floor), nextIp());
    const manager = await SocketClient.open(proxied.port, { 'x-forwarded-for': ip });
    expect(await manager.authenticate(proxied.manager.token)).toMatchObject({
      type: 'connection.authenticated',
    });
    manager.socket.terminate();
  });

  it('rule-10 does not trust X-Forwarded-For without a trusted proxy', async () => {
    const max = HOST_SOCKET_LIMITS.maxUnauthenticatedSocketsPerAddress;
    const hosts = await fill(direct, (i) => `172.16.0.${i + 1}`, max + 1);
    expect(await refusal(hosts[max]!)).toEqual(['unavailable', HOST_SOCKET_CLOSE.tryAgainLater]);
    hosts.forEach((h) => h.close());
    await sleep(300);
    const pc = await direct.pc(await direct.branch());
    const host = await connect(direct, pc, '172.16.9.9');
    // Adding the PC already stored 127.0.0.1: put another address there, so that only the
    // report's own write can bring it back.
    await direct.api.query(`UPDATE devices SET ip_address = '192.0.2.9' WHERE id = $1`, [pc.id]);
    await beat(host, pc);
    // Written by the next report timer tick, as in the test below.
    await vi.waitFor(async () => expect((await direct.device(pc.id)).ip).toBe('127.0.0.1'), {
      timeout: 5_000,
    });
  });

  it('rule-10 takes the address the trusted proxy added, not what the PC claimed before it', async () => {
    const pc = await proxied.pc(floor);
    const host = await connect(proxied, pc, '6.6.6.6, 10.99.0.1');
    await beat(host, pc);
    // Written by the next report timer tick (`reportMs`, 1 s), as long as the default wait itself.
    await vi.waitFor(async () => expect((await proxied.device(pc.id)).ip).toBe('10.99.0.1'), {
      timeout: 5_000,
    });
  });

  it('rule-10 limits connection attempts per address, not for the others', async () => {
    const ip = nextIp();
    const outcomes: string[] = [];
    for (let batch = 0; batch < 80 && !outcomes.includes('upgrade 429'); batch += 1) {
      outcomes.push(
        ...(await Promise.all(
          Array.from({ length: 20 }, () =>
            Host.open(proxied, ip).then(
              (h) => (h.close(), 'opened'),
              (e: Error) => e.message,
            ),
          ),
        )),
      );
    }
    expect(outcomes).toContain('upgrade 429');
    await connect(proxied, await proxied.pc(floor), nextIp());
  });

  it('rule-10 limits authenticated connections per address', async () => {
    const branch = await proxied.branch();
    const max = HOST_SOCKET_LIMITS.maxSocketsPerAddress;
    const pcs = await proxied.pcs(branch, max + 1);
    const ip = nextIp();
    for (let i = 0; i < max; i += 1) await connect(proxied, pcs[i]!, ip);
    const last = await Host.open(proxied, ip);
    last.send(authenticate(pcs[max]!));
    expect(await refusal(last)).toEqual(['unavailable', HOST_SOCKET_CLOSE.tryAgainLater]);
    await connect(proxied, pcs[max]!, nextIp());
  }, 180_000);

  it('rule-10 limits what one PC may ask on the device routes, not the PCs beside it', async () => {
    const [noisy, quiet] = [await proxied.pc(floor), await proxied.pc(floor)];
    const me = (pc: Pc) => proxied.api.request('GET', '/devices/me', { token: pc.token });
    const statuses: number[] = [];
    for (let i = 0; i < 90; i += 1) statuses.push((await me(noisy)).status);
    expect(statuses[0]).toBe(200);
    expect(statuses).toContain(429);
    expect((await me(quiet)).status).toBe(200);
  });
});

describe('200 PCs reconnect at once from one address', () => {
  it('rule-11 all are back well within 180 s, and managers are not shut out', async () => {
    const branch = await direct.branch();
    const pcs = await direct.pcs(branch, 200);
    const started = Date.now();
    let refused = 0;
    // As the client does: a new token, then the socket, and after any refusal wait and try again.
    const back = async (pc: Pc, i: number): Promise<Host> => {
      for (;;) {
        try {
          const reply = await direct.api.request('POST', '/devices/token', {
            body: {
              setupKey: branch.key,
              macAddress: pc.mac,
              bootId: pc.bootId,
              clientVersion: '1.0.0',
            },
          });
          if (reply.status !== 200) throw new Error(`token ${reply.status}`);
          pc.token = reply.json?.accessToken as string;
          return await connect(direct, pc);
        } catch {
          refused += 1;
          if (Date.now() - started > 90_000) throw new Error(`not back after ${refused} refusals`);
          await sleep(500 + (i % 20) * 100);
        }
      }
    };
    const all = Promise.all(pcs.map(back));
    // Meanwhile a manager signs in, opens the map socket and reads.
    const manager = await direct.api.signedInOperator({
      assignments: [{ permissions: ['devices.manage', 'hosts.view'] }],
    });
    const socket = await SocketClient.open(direct.port);
    expect(await socket.authenticate(manager.token)).toMatchObject({
      type: 'connection.authenticated',
    });
    const list = await direct.api.request('GET', `/branches/${branch.id}/devices`, {
      token: manager.token,
    });
    expect(list.status, list.text).toBe(200);
    const hosts = await all;
    const took = Date.now() - started;
    process.stdout.write(`200 PCs back in ${took} ms after ${refused} refusals\n`);
    expect(took).toBeLessThan(60_000);
    await Promise.all(hosts.map((host, i) => beat(host, pcs[i]!)));
    socket.socket.terminate();
  }, 180_000);
});
