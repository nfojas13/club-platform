// Acceptance tests of the wake command (P2-15), written from the criteria in docs/PLAN.md, spec
// rules 10 and 11, the contract and ADR 0025, "Wake-on-LAN in detail", not from the builder's code.
//
// The real API against PostgreSQL, and a local socket on which each test puts what it needs: the
// real helper with a made-up network and a sender that only records, a helper process that can be
// killed, or a fake that misbehaves. No packet is ever sent. Every password here is made up.
//
// Lines starting with "[P2-15 observed]" record answers that the criteria do not fix.
//
// Not covered: a real PC that wakes; the packet on a real network.
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOST_SOCKET_PATH } from '@club/contracts';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { startWakeServer } from '../../src/lan-helper/wake-server.js';
import { addressOf } from '../helpers.js';
import {
  removeHelperBuild,
  socketPath,
  startHelperProcess,
  type HelperProcess,
  type Packet,
} from '../lan-helper/p2-15-helper-process.js';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);
const schemaIds: Record<string, string> = {};
for (const name of ['common', 'play']) {
  const schema = JSON.parse(
    readFileSync(
      new URL(`../../../../packages/contracts/schemas/${name}.schema.json`, import.meta.url),
      'utf8',
    ),
  ) as { $id: string };
  ajv.addSchema(schema);
  schemaIds[name] = schema.$id;
}

const ALL = [
  'devices.manage',
  'hosts.view',
  'hosts.manage',
  'hosts.control',
  'sessions.manage',
  'customers.view',
  'customers.manage',
] as const;

const PATH = socketPath();
const NETWORK = () => ({
  eth0: [
    {
      family: 'IPv4' as const,
      address: '192.0.2.10',
      netmask: '255.255.255.0',
      internal: false,
      mac: '00:00:00:00:00:00',
      cidr: null,
    },
  ],
});

let api: ApiHarness;
let manager: SignedIn;
let macs = 0;

// ------------------------------------------------------------------ what is on the socket

let stop: (() => Promise<void>) | undefined;
const packets: Packet[] = [];

async function stopHelper(): Promise<void> {
  const current = stop;
  stop = undefined;
  await current?.();
}

/** The real helper on the socket; its packets land in `packets`. */
async function realHelper(networks: typeof NETWORK | (() => object) = NETWORK): Promise<void> {
  await stopHelper();
  const server = await startWakeServer({
    path: PATH,
    onError: (err) => expect.unreachable(err.message),
    interfaces: networks as typeof NETWORK,
    openSender: () =>
      Promise.resolve({
        send: (packet, port, address) => {
          packets.push({ hex: packet.toString('hex'), port, address });
          return Promise.resolve(true);
        },
        close: () => undefined,
      }),
  });
  stop = () => server.close();
}

interface Asked {
  readonly v: number;
  readonly op: string;
  readonly mac?: string;
}

type Behaviour = (socket: Socket, asked: Asked) => unknown;

const asked: Asked[] = [];
const wakes = () => asked.filter((a) => a.op === 'wake');

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const OK = line({ v: 1, ok: true });
const ok: Behaviour = (socket) => socket.end(OK);
const says =
  (text: string): Behaviour =>
  (socket) =>
    socket.end(text);
const hang: Behaviour = () => undefined;
const drop: Behaviour = (socket) => socket.destroy();

/** A helper that does what the test says, and notes what it is asked. */
async function fakeHelper(behaviour: Behaviour): Promise<Server> {
  await stopHelper();
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    let text = '';
    socket.on('data', (chunk) => {
      text += String(chunk);
      if (!text.endsWith('\n')) return;
      const request = JSON.parse(text) as Asked;
      text = '';
      asked.push(request);
      void behaviour(socket, request);
    });
  });
  // A killed helper leaves its socket file behind (not a Windows pipe), as the real one expects.
  if (process.platform !== 'win32') rmSync(PATH, { force: true });
  await new Promise<void>((resolve) => server.listen({ path: PATH }, resolve));
  stop = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      sockets.forEach((s) => s.destroy());
    });
  return server;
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
  readonly branch: Branch;
}

const hosts: WebSocket[] = [];

async function newBranch(): Promise<Branch> {
  const id = await api.createBranch();
  const reply = await api.request('POST', `/branches/${id}/setup-codes`, { token: manager.token });
  expect(reply.status, reply.text).toBe(201);
  return { id, key: (reply.json?.setupCode as string).split(':').pop() as string };
}

async function newPc(at?: Branch): Promise<Pc> {
  const branch = at ?? (await newBranch());
  const n = ++macs;
  const mac = `02:15:00:00:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
  const added = await api.request('POST', '/devices/hello', {
    body: { setupKey: branch.key, macAddress: mac, clientVersion: '1.0.0' },
  });
  expect(added.status, added.text).toBe(200);
  return {
    mac,
    branch,
    id: added.json?.deviceId as string,
    stationId: added.json?.stationId as string,
  };
}

async function deviceToken(pc: Pc, bootId: string): Promise<string> {
  const reply = await api.request('POST', '/devices/token', {
    body: { setupKey: pc.branch.key, macAddress: pc.mac, bootId, clientVersion: '1.0.0' },
  });
  expect(reply.status, reply.text).toBe(200);
  return reply.json?.accessToken as string;
}

/** Connects the PC's socket and keeps what it receives. */
async function online(pc: Pc): Promise<{ frames: string[] }> {
  const bootId = randomUUID();
  const accessToken = await deviceToken(pc, bootId);
  const socket = new WebSocket(`ws://127.0.0.1:${addressOf(api.app).port}${HOST_SOCKET_PATH}`);
  hosts.push(socket);
  const frames: string[] = [];
  socket.on('message', (raw) => frames.push((raw as Buffer).toString()));
  socket.on('error', () => undefined);
  await new Promise((resolve) => socket.once('open', resolve));
  socket.send(
    JSON.stringify({ type: 'authenticate', accessToken, bootId, clientVersion: '1.0.0' }),
  );
  await vi.waitFor(() => expect(frames.join()).toContain('host.seat_state'), { timeout: 5_000 });
  return { frames };
}

const commandPath = (branch: string, station: string) =>
  `/branches/${branch}/stations/${station}/commands`;

async function wake(
  pc: Pick<Pc, 'branch' | 'stationId'>,
  as: { token?: string; key?: string; body?: object } = {},
): Promise<ApiReply & { ms: number }> {
  const from = Date.now();
  const reply = await api.request('POST', commandPath(pc.branch.id, pc.stationId), {
    token: as.token ?? manager.token,
    body: as.body ?? { type: 'wake' },
    ...(as.key === undefined ? {} : { headers: { 'idempotency-key': as.key } }),
  });
  if (reply.status === 200) {
    const validate = ajv.getSchema(
      `${schemaIds.play}#/$defs/StationCommandResult`,
    ) as ValidateFunction;
    expect(validate(reply.json) ? [] : validate.errors, reply.text).toEqual([]);
  }
  return { ...reply, ms: Date.now() - from };
}

const outcome = (r: ApiReply) => [r.status, r.json?.code];
const UNAVAILABLE = [409, 'wake_unavailable'];

const one = async (sql: string, values: unknown[] = []) => (await api.query(sql, values))[0];
const commandsAt = (stationId: string) =>
  api.query('SELECT * FROM host_commands WHERE station_id = $1 ORDER BY requested_at, id', [
    stationId,
  ]);
const auditOf = (stationId: string) =>
  api.query(`SELECT * FROM audit_log WHERE entity_id = $1 AND action = 'station.command_sent'`, [
    stationId,
  ]);
const count = async (table: 'host_commands' | 'audit_log' | 'idempotency_keys' | 'outbox_events') =>
  (await one(`SELECT count(*)::int AS n FROM ${table}`))?.n as number;
const everything = async () => [
  await count('host_commands'),
  await count('audit_log'),
  await count('idempotency_keys'),
  await count('outbox_events'),
];

async function bareStation(branchId: string): Promise<string> {
  const row = await one(
    `INSERT INTO stations (id, branch_id, number, name)
     SELECT uuidv7(), $1, coalesce(max(number), 0) + 1, 'No PC' FROM stations WHERE branch_id = $1
     RETURNING id`,
    [branchId],
  );
  return row?.id as string;
}

const operator = (branchId?: string, permissions: readonly (typeof ALL)[number][] = ALL) =>
  api.signedInOperator({
    assignments: [{ permissions, ...(branchId === undefined ? {} : { branchId }) }],
  });

beforeAll(async () => {
  api = await ApiHarness.start({
    pcConfig: {
      lanHelperSocket: PATH,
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
  hosts.splice(0).forEach((s) => s.terminate());
  await stopHelper();
  packets.length = 0;
  asked.length = 0;
});

afterAll(async () => {
  await api?.close();
  removeHelperBuild();
});

// ------------------------------------------------------------------ sent

describe('the wake command', () => {
  it('rule-10 sends the magic packet for the PC of that seat, answers sent and is audited', async () => {
    await realHelper();
    const branch = await newBranch();
    const [other, pc] = [await newPc(branch), await newPc(branch)];
    const staff = await operator(branch.id, ['hosts.control']);
    const seatBefore = await one('SELECT * FROM stations WHERE id = $1', [pc.stationId]);
    const events = await count('outbox_events');

    const reply = await wake(pc, { token: staff.token });

    expect(reply.status, reply.text).toBe(200);
    expect(reply.json).toEqual({
      commandId: expect.any(String) as string,
      type: 'wake',
      status: 'sent',
    });
    expect(reply.text).not.toMatch(/woken|awake/i);
    await vi.waitFor(() => expect(packets).toHaveLength(1));
    const hex = pc.mac.replaceAll(':', '');
    expect(packets).toEqual([
      { hex: 'ff'.repeat(6) + hex.repeat(16), port: 9, address: '192.0.2.255' },
    ]);
    expect(packets[0]?.hex).not.toContain(other.mac.replaceAll(':', ''));

    const rows = await commandsAt(pc.stationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: reply.json?.commandId,
      type: 'wake',
      status: 'sent',
      expires_at: null,
      requested_by: staff.id,
    });
    const audit = await auditOf(pc.stationId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_id: staff.id, branch_id: branch.id });
    const text = JSON.stringify(audit[0]);
    expect(text).toContain('wake');
    expect(text).toContain(pc.id);
    expect(text).not.toContain(pc.mac);
    expect(text.toLowerCase()).not.toContain(hex);
    expect(await one('SELECT * FROM stations WHERE id = $1', [pc.stationId])).toEqual(seatBefore);
    expect(await count('outbox_events')).toBe(events);
    expect(api.capture.text).not.toContain(pc.mac);
  });

  it('the MAC address comes from the server, never from the request', async () => {
    await realHelper();
    const pc = await newPc();
    const reply = await wake(pc, { body: { type: 'wake', mac: '02:99:99:99:99:99' } });
    console.log(
      `[P2-15 observed] a mac in the request: ${reply.status} ${String(reply.json?.code)}`,
    );
    expect([200, 400, 422]).toContain(reply.status);
    const also = await wake(pc, { body: { type: 'wake', macAddress: '02:99:99:99:99:99' } });
    expect([200, 400, 422]).toContain(also.status);
    await sleep(100);
    expect(packets.every((p) => !p.hex.includes('029999999999'))).toBe(true);
  });

  it('asks check before and wake only after the commit, with no transaction open', async () => {
    const pc = await newPc();
    const seen: { op: string; rows: number; audits: number; inTransaction: number }[] = [];
    await fakeHelper(async (socket, request) => {
      const inTransaction = (await one(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid()
           AND state LIKE 'idle in transaction%'`,
      )) as { n: number };
      seen.push({
        op: request.op,
        rows: (await commandsAt(pc.stationId)).length,
        audits: (await auditOf(pc.stationId)).length,
        inTransaction: inTransaction.n,
      });
      socket.end(OK);
    });
    expect((await wake(pc)).status).toBe(200);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(asked).toEqual([
      { v: 1, op: 'check' },
      { v: 1, op: 'wake', mac: pc.mac },
    ]);
    expect(seen).toEqual([
      { op: 'check', rows: 0, audits: 0, inTransaction: 0 },
      { op: 'wake', rows: 1, audits: 1, inTransaction: 0 },
    ]);
  });

  it('is allowed in maintenance, locked, with a session, blocked and while the PC is on', async () => {
    await realHelper();
    const maintenance = await newPc();
    await api.query(`UPDATE stations SET service_state = 'maintenance' WHERE id = $1`, [
      maintenance.stationId,
    ]);
    const locked = await newPc();
    const lock = await wake(locked, { body: { type: 'lock' } });
    expect(lock.status, lock.text).toBe(200);
    const blocked = await newPc();
    const version = (await one('SELECT version FROM devices WHERE id = $1', [blocked.id]))
      ?.version as number;
    const block = await api.request(
      'POST',
      `/branches/${blocked.branch.id}/devices/${blocked.id}/block`,
      { token: manager.token, body: { version } },
    );
    expect(block.status, block.text).toBe(200);

    for (const pc of [maintenance, locked, blocked]) {
      const reply = await wake(pc);
      expect(reply.status, reply.text).toBe(200);
    }
    expect(await one('SELECT status FROM devices WHERE id = $1', [blocked.id])).toEqual({
      status: 'blocked',
    });

    const on = await newPc();
    const { frames } = await online(on);
    const started = await api.request(
      'POST',
      `/branches/${on.branch.id}/stations/${on.stationId}/sessions`,
      { token: manager.token, body: { kind: 'guest' } },
    );
    expect(started.status, started.text).toBe(201);
    const session = () => one('SELECT * FROM sessions WHERE id = $1', [started.json?.id]);
    const before = await session();
    const reply = await wake(on);
    expect(reply.status, reply.text).toBe(200);
    await sleep(700);
    const after = await session();
    expect([after?.status, after?.version]).toEqual([before?.status, before?.version]);
    expect(frames.join()).not.toContain('host.command');
    await vi.waitFor(() => expect(packets).toHaveLength(4));
  });

  it('rule-11 does not wait for a change of the seat that holds its row', async () => {
    await realHelper();
    const pc = await newPc();
    await api.sandbox.as(api.sandbox.superUrl(), async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT 1 FROM stations WHERE id = $1 FOR NO KEY UPDATE', [pc.stationId]);
        const reply = await wake(pc);
        expect(reply.status, reply.text).toBe(200);
        expect(reply.ms).toBeLessThan(2_000);
      } finally {
        await c.query('ROLLBACK');
      }
    });
  });
});

// ------------------------------------------------------------------ repeats

describe('the same key sends once', () => {
  it('rule-11 a replay sends nothing and answers the same, also with the helper gone', async () => {
    await realHelper();
    const pc = await newPc();
    const key = randomUUID();
    const first = await wake(pc, { key });
    expect(first.status, first.text).toBe(200);
    await vi.waitFor(() => expect(packets).toHaveLength(1));

    const again = await wake(pc, { key });
    expect([again.status, again.json]).toEqual([200, first.json]);
    await sleep(200);
    expect(packets).toHaveLength(1);

    await stopHelper();
    const gone = await wake(pc, { key });
    expect([gone.status, gone.json]).toEqual([200, first.json]);
    expect(await commandsAt(pc.stationId)).toHaveLength(1);
    expect(await auditOf(pc.stationId)).toHaveLength(1);
  });

  it('rule-11 five submits at once with one key send one packet', async () => {
    await realHelper();
    const pc = await newPc();
    const key = randomUUID();
    const replies = await Promise.all(Array.from({ length: 5 }, () => wake(pc, { key })));
    const done = replies.filter((r) => r.status === 200);
    expect(done.length).toBeGreaterThan(0);
    expect(new Set(done.map((r) => r.json?.commandId)).size).toBe(1);
    for (const r of replies.filter((x) => x.status !== 200)) {
      expect(r.status, r.text).toBe(409);
    }
    await sleep(300);
    expect(packets).toHaveLength(1);
    expect(await commandsAt(pc.stationId)).toHaveLength(1);
  });

  it('a new key sends again; the same key for another command sends nothing', async () => {
    await realHelper();
    const pc = await newPc();
    const key = randomUUID();
    await wake(pc, { key });
    await wake(pc);
    await vi.waitFor(() => expect(packets).toHaveLength(2));
    const reused = await wake(pc, { key, body: { type: 'lock' } });
    expect(reused.json?.code, reused.text).toBe('idempotency_key_reused');
    await sleep(100);
    expect(packets).toHaveLength(2);
    expect(await commandsAt(pc.stationId)).toHaveLength(2);
  });
});

// ------------------------------------------------------------------ the helper is not there

const flood = 'x'.repeat(100_000);
const BROKEN: readonly (readonly [string, Behaviour | undefined])[] = [
  ['is missing', undefined],
  ['hangs', hang],
  ['closes without a reply', drop],
  ['closes in the middle of a reply', says('{"v":1,"ok":')],
  ['closes without ending the line', says('{"v":1,"ok":true}')],
  ['answers no JSON', says('sure\n')],
  ['answers an empty line', says('\n')],
  ['answers null', says('null\n')],
  ['answers another version', says(line({ v: 2, ok: true }))],
  ['answers ok as a string', says(line({ v: 1, ok: 'true' }))],
  ['answers an unknown field', says(line({ v: 1, ok: true, woken: true }))],
  ['answers ok:false without an error', says(line({ v: 1, ok: false }))],
  ['answers an unknown error', says(line({ v: 1, ok: false, error: 'busy' }))],
  ['has no network', says(line({ v: 1, ok: false, error: 'no_network' }))],
  ['cannot send', says(line({ v: 1, ok: false, error: 'send_failed' }))],
  ['calls it a bad request', says(line({ v: 1, ok: false, error: 'bad_request' }))],
  ['answers over 200 bytes', says(`${' '.repeat(300)}${OK}`)],
  ['answers a flood', (socket) => socket.write(flood)],
  [
    'trickles its answer for ever',
    (socket) => {
      const timer = setInterval(() => socket.write(' '), 100);
      socket.on('close', () => clearInterval(timer));
    },
  ],
];

describe('rule-10 no wake without a helper that says ok', () => {
  it.each(BROKEN)(
    'a helper that %s: 409 wake_unavailable, nothing recorded, the key still works',
    async (_name, behaviour) => {
      const pc = await newPc();
      if (behaviour) await fakeHelper(behaviour);
      const key = randomUUID();
      const before = await everything();

      const reply = await wake(pc, { key });

      expect(outcome(reply), reply.text).toEqual(UNAVAILABLE);
      expect(reply.ms).toBeLessThan(2_000);
      expect(await everything()).toEqual(before);
      expect(wakes()).toEqual([]);

      await realHelper();
      const retry = await wake(pc, { key });
      expect(retry.status, retry.text).toBe(200);
      await vi.waitFor(() => expect(packets).toHaveLength(1));
      expect(await commandsAt(pc.stationId)).toHaveLength(1);
    },
  );

  it('the real helper with no network: 409, and the key works once there is one', async () => {
    const pc = await newPc();
    let up = false;
    await realHelper(() => (up ? NETWORK() : {}));
    const key = randomUUID();
    expect(outcome(await wake(pc, { key }))).toEqual(UNAVAILABLE);
    up = true;
    expect((await wake(pc, { key })).status).toBe(200);
  });

  it('a helper that was killed works again after its restart, with the same API', async () => {
    await stopHelper();
    const pc = await newPc();
    const running: HelperProcess[] = [];
    try {
      running.push(await startHelperProcess(PATH));
      expect((await wake(pc)).status).toBe(200);
      await running[0]?.kill();
      const key = randomUUID();
      const down = await wake(pc, { key });
      expect(outcome(down), down.text).toEqual(UNAVAILABLE);
      expect(down.ms).toBeLessThan(2_000);
      running.push(await startHelperProcess(PATH));
      const up = await wake(pc, { key });
      expect(up.status, up.text).toBe(200);
      await vi.waitFor(() => expect(running[1]?.packets).toHaveLength(1));
    } finally {
      for (const helper of running) await helper.kill();
    }
  });
});

// ------------------------------------------------------------------ lost after the commit

const AFTER: readonly (readonly [string, Behaviour])[] = [
  ['cannot send', says(line({ v: 1, ok: false, error: 'send_failed' }))],
  ['has lost its network', says(line({ v: 1, ok: false, error: 'no_network' }))],
  ['closes without a reply', drop],
  ['hangs', hang],
  ['answers nonsense', says('sure\n')],
  ['answers over 200 bytes', says(`${' '.repeat(300)}${OK}`)],
];

describe('a failure after the commit', () => {
  const failed = async (pc: Pc, key: string, reply: ApiReply & { ms: number }) => {
    expect(reply.status, reply.text).toBe(200);
    expect(reply.json?.status).toBe('sent');
    expect(reply.ms).toBeLessThan(2_500);
    await vi.waitFor(async () =>
      expect((await commandsAt(pc.stationId)).map((r) => r.status)).toEqual(['failed']),
    );
    expect(await auditOf(pc.stationId)).toHaveLength(1);
    await realHelper();
    const again = await wake(pc, { key });
    expect([again.status, again.json?.commandId]).toEqual([200, reply.json?.commandId]);
    await sleep(200);
    expect(packets).toEqual([]);
  };

  it.each(AFTER)(
    'a helper that %s marks the command failed, and the key sends nothing more',
    async (_name, behaviour) => {
      const pc = await newPc();
      await fakeHelper((socket, request) =>
        request.op === 'check' ? ok(socket, request) : behaviour(socket, request),
      );
      const key = randomUUID();
      const reply = await wake(pc, { key });
      expect(wakes()).toHaveLength(1);
      await failed(pc, key, reply);
    },
  );

  it('a helper that is gone between check and wake marks the command failed', async () => {
    const pc = await newPc();
    const server: Server = await fakeHelper((socket) => {
      // No new connection is taken from here on; this one still gets its reply.
      server.close();
      socket.end(OK);
    });
    const key = randomUUID();
    const reply = await wake(pc, { key });
    expect(wakes()).toEqual([]);
    await failed(pc, key, reply);
  });
});

// ------------------------------------------------------------------ who and where

describe('the refusals', () => {
  /** With the helper up and again without it: the same answer, nothing recorded, nothing sent. */
  async function refused(
    call: () => Promise<ApiReply>,
    status: number,
    code?: string,
  ): Promise<void> {
    for (const up of [true, false]) {
      if (up) await realHelper();
      else await stopHelper();
      const before = await everything();
      const reply = await call();
      expect(reply.status, reply.text).toBe(status);
      if (code) expect(reply.json?.code).toBe(code);
      expect(await everything()).toEqual(before);
    }
    await sleep(100);
    expect(packets).toEqual([]);
  }

  it('rule-10 without hosts.control: 403, also with every other permission', async () => {
    const pc = await newPc();
    const staff = await operator(
      pc.branch.id,
      ALL.filter((p) => p !== 'hosts.control'),
    );
    await refused(() => wake(pc, { token: staff.token }), 403, 'forbidden');
  });

  it("rule-10 another branch's operator is refused (404), and so is its seat under our path", async () => {
    const pc = await newPc();
    const theirs = await newPc();
    const stranger = await operator(theirs.branch.id);
    await refused(() => wake(pc, { token: stranger.token }), 404, 'not_found');
    const mine = await operator(theirs.branch.id);
    await refused(
      () => wake({ branch: theirs.branch, stationId: pc.stationId }, { token: mine.token }),
      404,
      'not_found',
    );
    await refused(() => wake({ branch: theirs.branch, stationId: randomUUID() }), 404);
  });

  it('rule-10 no token, and the token of a PC', async () => {
    const pc = await newPc();
    await refused(() => wake(pc, { token: 'not-a-token' }), 401);
    const token = await deviceToken(pc, randomUUID());
    await realHelper();
    const reply = await wake(pc, { token });
    expect([401, 403], reply.text).toContain(reply.status);
    expect(await commandsAt(pc.stationId)).toEqual([]);
    expect(packets).toEqual([]);
  });

  it('a seat with no PC: station_has_no_pc', async () => {
    const branch = await newBranch();
    const stationId = await bareStation(branch.id);
    await refused(() => wake({ branch, stationId }), 409, 'station_has_no_pc');
  });

  it('a retired seat: station_retired', async () => {
    const branch = await newBranch();
    const stationId = await bareStation(branch.id);
    await api.query('UPDATE stations SET retired = true WHERE id = $1', [stationId]);
    await refused(() => wake({ branch, stationId }), 409, 'station_retired');
  });

  it('an archived branch: branch_already_archived, and the key is free once it is back', async () => {
    const pc = await newPc();
    await api.query(`UPDATE branches SET status = 'archived' WHERE id = $1`, [pc.branch.id]);
    await refused(() => wake(pc), 409, 'branch_already_archived');
    const key = randomUUID();
    expect((await wake(pc, { key })).status).toBe(409);
    await api.query(`UPDATE branches SET status = 'active' WHERE id = $1`, [pc.branch.id]);
    await realHelper();
    expect((await wake(pc, { key })).status).toBe(200);
  });

  it('a permission taken away stops the next wake', async () => {
    await realHelper();
    const pc = await newPc();
    const staff = await operator(pc.branch.id, ['hosts.control', 'hosts.view']);
    expect((await wake(pc, { token: staff.token })).status).toBe(200);
    await api.query('DELETE FROM operator_assignments WHERE operator_id = $1', [staff.id]);
    const reply = await wake(pc, { token: staff.token });
    expect([403, 404], reply.text).toContain(reply.status);
    await sleep(200);
    expect(packets).toHaveLength(1);
  });

  it('a server without LAN_HELPER_SOCKET: wake_unavailable, nothing recorded', async () => {
    await realHelper();
    const pc = await newPc();
    const { DEVICES_CONFIG } = await import('../../src/modules/devices/devices.tokens.js');
    const config = api.app.get<{ lanHelperSocket: string | undefined }>(DEVICES_CONFIG, {
      strict: false,
    });
    const key = randomUUID();
    const before = await everything();
    config.lanHelperSocket = undefined;
    try {
      expect(outcome(await wake(pc, { key }))).toEqual(UNAVAILABLE);
      expect(await everything()).toEqual(before);
    } finally {
      config.lanHelperSocket = PATH;
    }
    expect((await wake(pc, { key })).status).toBe(200);
  });
});
