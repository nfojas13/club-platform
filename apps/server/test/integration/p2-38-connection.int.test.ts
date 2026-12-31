import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOST_SOCKET_PATH } from '@club/contracts';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { LiveHosts } from '../../src/modules/devices/index.js';
import { ApiHarness, type SignedIn } from './api-harness.js';

/** P2-38: one live connection per PC, and boot ids. */

let harness: ApiHarness;
let manager: SignedIn;
let branch: { id: string; key: string };
let macs = 0;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  harness = await ApiHarness.start();
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  manager = await harness.signedInOperator({
    assignments: [{ permissions: ['devices.manage'] }],
  });
  const id = await harness.createBranch();
  const reply = await harness.request('POST', `/branches/${id}/setup-codes`, {
    token: manager.token,
  });
  expect(reply.status, reply.text).toBe(201);
  branch = { id, key: (reply.json?.setupCode as string).split(':').pop() as string };
});

afterEach(() => {
  vi.restoreAllMocks();
  sockets.splice(0).forEach((socket) => socket.terminate());
});

afterAll(async () => {
  await harness?.close();
});

async function newPc() {
  const n = ++macs;
  const mac = `02:00:00:38:00:${n.toString(16).padStart(2, '0')}`;
  const body = { setupKey: branch.key, macAddress: mac, clientVersion: '1.0.0' };
  const added = await harness.request('POST', '/devices/hello', { body });
  expect(added.status, added.text).toBe(200);
  const id = added.json?.deviceId as string;
  const stationId = added.json?.stationId as string;
  /** One run of the client service: a boot id and its token. */
  const boot = async (bootId: string = randomUUID()) => {
    const reply = await harness.request('POST', '/devices/token', { body: { ...body, bootId } });
    expect(reply.status, reply.text).toBe(200);
    return { bootId, token: reply.json?.accessToken as string };
  };
  return { id, stationId, boot };
}

type Boot = { bootId: string; token: string };

async function open() {
  const port = new URL(harness.base).port;
  const socket = new WebSocket(`ws://127.0.0.1:${port}${HOST_SOCKET_PATH}`);
  sockets.push(socket);
  const messages: { type: string; data: Record<string, unknown> }[] = [];
  socket.on('message', (data) =>
    messages.push(JSON.parse((data as Buffer).toString('utf8')) as (typeof messages)[number]),
  );
  socket.on('error', () => undefined);
  const closed = new Promise<number>((resolve) => socket.once('close', resolve));
  await new Promise<void>((resolve) => socket.once('open', () => resolve()));
  return {
    socket,
    messages,
    closed,
    send: (message: unknown) => socket.send(JSON.stringify(message)),
  };
}

type Host = Awaited<ReturnType<typeof open>>;

const authenticate = (boot: Boot, over: Record<string, unknown> = {}) => ({
  type: 'authenticate',
  accessToken: boot.token,
  bootId: boot.bootId,
  clientVersion: '1.0.0',
  ...over,
});

const heartbeat = (boot: Boot, over: Record<string, unknown> = {}) => ({
  type: 'heartbeat',
  bootId: boot.bootId,
  clientVersion: '1.0.0',
  ...over,
});

const accepted = (host: Host) =>
  vi.waitFor(() => expect(host.messages[0]?.type).toBe('host.authenticated'), { timeout: 5_000 });

async function connect(boot: Boot) {
  const host = await open();
  host.send(authenticate(boot));
  await accepted(host);
  return host;
}

const codeOf = (host: Host) => host.messages.find((m) => m.type === 'connection.error')?.data.code;

async function seat(stationId: string, bootId: string, status: 'active' | 'pending' = 'active') {
  const [customer] = await harness.query(
    `INSERT INTO customers (id, home_branch_id, kind, display_name)
     VALUES (uuidv7(), $1, 'guest', 'Guest') RETURNING id`,
    [branch.id],
  );
  const [session] = await harness.query(
    `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id, status,
       pending_since)
     VALUES (uuidv7(), $1, $2, $3, 'pc', $4, $5::text,
       CASE WHEN $5::text = 'pending' THEN now() END) RETURNING id`,
    [branch.id, stationId, customer?.id, bootId, status],
  );
  return session?.id as string;
}

async function stateOf(sessionId: string) {
  const [session] = await harness.query(
    `SELECT status, end_reason, version FROM sessions WHERE id = $1`,
    [sessionId],
  );
  const events = await harness.query(
    `SELECT type, end_reason FROM session_events WHERE session_id = $1`,
    [sessionId],
  );
  const audit = await harness.query(
    `SELECT action, actor_type, actor_id, device_id, branch_id, changes FROM audit_log
     WHERE entity_id = $1`,
    [sessionId],
  );
  return { session, events, audit };
}

const device = async (id: string) =>
  (
    await harness.query(
      `SELECT duplicate_seen_at, last_seen_at, client_version, computer_name FROM devices
       WHERE id = $1`,
      [id],
    )
  )[0];

/** From here on every socket has been silent for this long, as `LiveHosts` counts it. */
function later(ms: number): void {
  const real = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => real() + ms);
}

const live = () => harness.app.get(LiveHosts);

/** A socket the server no longer hears: it reads nothing, so it answers no ping either. */
const halfOpen = (host: Host) => host.socket.pause();

describe('one live connection per PC', () => {
  it.each(['the same boot id', 'another boot id'])(
    'rule-10 refuses a second connection with %s while the first answers, and flags the seat',
    async (which) => {
      const pc = await newPc();
      const boot = await pc.boot();
      // Both tokens first: with a live socket the other boot id gets none.
      const second = which === 'the same boot id' ? boot : await pc.boot();
      const first = await connect(boot);
      const session = await seat(pc.stationId, boot.bootId);
      await vi.waitFor(async () => expect((await device(pc.id))?.client_version).toBe('1.0.0'));
      await sleep(1_200);
      const before = await device(pc.id);
      expect(before?.duplicate_seen_at).toBeNull();

      const other = await open();
      other.send(authenticate(second, { clientVersion: '9.0.0' }));
      // Already on its way when the refusal comes.
      other.send(heartbeat(second, { clientVersion: '9.0.0', computerName: 'INTRUDER' }));
      expect(await other.closed).toBe(4409);
      expect(codeOf(other)).toBe('duplicate_device');
      await sleep(1_200);

      const after = await device(pc.id);
      expect(after?.duplicate_seen_at).not.toBeNull();
      expect({ ...after, duplicate_seen_at: null }).toEqual(before);
      expect((await stateOf(session)).session).toMatchObject({ status: 'active', version: 1 });
      expect(first.socket.readyState).toBe(WebSocket.OPEN);
      expect(live().isLive(pc.id, boot.bootId)).toBe(true);
    },
  );

  it('rule-10 replaces a half-open socket past 30 s; its late messages change nothing', async () => {
    const pc = await newPc();
    const old = await pc.boot();
    const stale = await connect(old);
    halfOpen(stale);
    const session = await seat(pc.stationId, old.bootId);
    // A fast restart of the PC: while the old socket counts as live, the new boot gets nothing.
    const refused = await harness.request('POST', '/devices/token', {
      body: {
        setupKey: branch.key,
        macAddress: `02:00:00:38:00:${macs.toString(16).padStart(2, '0')}`,
        clientVersion: '1.0.0',
        bootId: randomUUID(),
      },
    });
    expect(refused.status).toBe(409);

    later(30_001);
    const boot = await pc.boot();
    const next = await connect(boot);
    expect((await stateOf(session)).session).toMatchObject({
      status: 'ended',
      end_reason: 'pc_rebooted',
    });
    // The new socket's own report is written by now.
    await sleep(1_500);
    const before = await device(pc.id);

    // What the old socket still had on its way, then its close.
    stale.send(heartbeat(old, { clientVersion: '8.0.0', computerName: 'OLD-BOOT' }));
    stale.send(authenticate(old));
    stale.socket.resume();
    expect(await stale.closed).toBe(4409);
    await sleep(1_500);
    expect(await device(pc.id)).toEqual(before);
    expect(live().isLive(pc.id, boot.bootId)).toBe(true);
    expect((await stateOf(session)).events).toHaveLength(1);
    expect(next.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('lets one of two sockets that authenticate at the same moment in, told of once', async () => {
    const pc = await newPc();
    const boots = [await pc.boot(), await pc.boot()];
    const session = await seat(pc.stationId, randomUUID());
    const connected = vi.spyOn(live(), 'connected');
    for (const [a, b] of [
      [0, 1],
      [1, 0],
    ] as const) {
      connected.mockClear();
      const hosts = [await open(), await open()];
      hosts[0]!.send(authenticate(boots[a]!));
      hosts[1]!.send(authenticate(boots[b]!));
      await vi.waitFor(() => expect(hosts.every((host) => host.messages.length > 0)).toBe(true));
      const winners = hosts.filter((host) => host.messages[0]?.type === 'host.authenticated');
      expect(winners).toHaveLength(1);
      expect(codeOf(hosts.find((host) => host !== winners[0])!)).toBe('duplicate_device');
      expect(connected).toHaveBeenCalledTimes(1);
      expect(live().isLive(pc.id, connected.mock.calls[0]![1])).toBe(true);
      winners[0]!.socket.close();
      await vi.waitFor(() => expect(live().answers(pc.id)).toBe(false));
    }
    expect((await stateOf(session)).events).toHaveLength(1);
  });

  it('forgets a socket that closes, so that the next one is let in at once', async () => {
    const pc = await newPc();
    const boot = await pc.boot();
    const first = await connect(boot);
    first.socket.close();
    await vi.waitFor(() => expect(live().answers(pc.id)).toBe(false));
    await connect(boot);
    expect((await device(pc.id))?.duplicate_seen_at).toBeNull();
  });
});

describe('boot ids', () => {
  it.each(['active', 'pending'] as const)(
    'rule-01 a new boot id ends the %s session of the old one, audited, before the answer',
    async (status) => {
      const pc = await newPc();
      const session = await seat(pc.stationId, randomUUID(), status);
      const boot = await pc.boot();
      // The token request ends nothing.
      expect((await stateOf(session)).session?.status).toBe(status);
      await connect(boot);
      // No waiting: committed before `host.authenticated` was sent.
      const state = await stateOf(session);
      expect(state.session).toMatchObject({ status: 'ended', end_reason: 'pc_rebooted' });
      expect(state.events).toEqual([{ type: 'ended', end_reason: 'pc_rebooted' }]);
      expect(state.audit).toEqual([
        {
          action: 'session.ended',
          actor_type: 'device',
          actor_id: pc.id,
          device_id: pc.id,
          branch_id: branch.id,
          changes: {
            endReason: { new: 'pc_rebooted' },
            stationId: { new: pc.stationId },
          },
        },
      ]);
    },
  );

  // Since P2-12 a pending session of the same boot id resumes; an active one is left as it is.
  it.each([
    ['active', 1, []],
    ['pending', 2, [{ type: 'resumed', end_reason: null }]],
  ] as const)('rule-01 the same boot id keeps the %s session', async (status, version, events) => {
    const pc = await newPc();
    const boot = await pc.boot();
    const session = await seat(pc.stationId, boot.bootId, status);
    await connect(boot);
    const state = await stateOf(session);
    expect(state.session).toMatchObject({ status: 'active', end_reason: null, version });
    expect([state.events, state.audit]).toEqual([events, []]);
  });

  it('rule-01 ends it once when the socket is lost between authenticate and the answer', async () => {
    const pc = await newPc();
    const session = await seat(pc.stationId, randomUUID());
    const boot = await pc.boot();
    const lost = await open();
    lost.socket.pause();
    lost.send(authenticate(boot));
    await vi.waitFor(async () => expect((await stateOf(session)).session?.status).toBe('ended'));
    lost.socket.terminate();
    await vi.waitFor(() => expect(live().answers(pc.id)).toBe(false));
    await connect(boot);
    const state = await stateOf(session);
    expect([state.events.length, state.audit.length]).toEqual([1, 1]);
    expect(state.session?.version).toBe(2);
  });

  it('rule-11 waits for the device row, and ends a session started under that lock', async () => {
    const pc = await newPc();
    const boot = await pc.boot();
    const starter = new pg.Client({ connectionString: harness.sandbox.superUrl() });
    await starter.connect();
    try {
      // As a session start of the old boot: the row lock, then the insert.
      await starter.query('BEGIN');
      await starter.query('SELECT 1 FROM devices WHERE id = $1 FOR NO KEY UPDATE', [pc.id]);
      const host = await open();
      host.send(authenticate(boot));
      await sleep(500);
      expect(host.messages).toEqual([]);
      const customer = await starter.query<{ id: string }>(
        `INSERT INTO customers (id, home_branch_id, kind, display_name)
         VALUES (uuidv7(), $1, 'guest', 'Guest') RETURNING id`,
        [branch.id],
      );
      const session = await starter.query<{ id: string }>(
        `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
         VALUES (uuidv7(), $1, $2, $3, 'pc', $4) RETURNING id`,
        [branch.id, pc.stationId, customer.rows[0]?.id, randomUUID()],
      );
      await starter.query('COMMIT');
      await accepted(host);
      expect((await stateOf(session.rows[0]!.id)).session).toMatchObject({
        status: 'ended',
        end_reason: 'pc_rebooted',
      });
    } finally {
      await starter.end();
    }
  });

  it.each(['authenticate', 'heartbeat'])(
    'rule-10 closes on a %s whose boot id is not the token’s, and changes nothing',
    async (type) => {
      const pc = await newPc();
      const boot = await pc.boot();
      const session = await seat(pc.stationId, boot.bootId);
      let host: Host;
      if (type === 'authenticate') {
        host = await open();
        host.send(authenticate(boot, { bootId: randomUUID() }));
      } else {
        host = await connect(boot);
        await vi.waitFor(async () => expect((await device(pc.id))?.client_version).toBe('1.0.0'));
        host.send(heartbeat(boot, { bootId: randomUUID(), clientVersion: '7.0.0' }));
      }
      expect(await host.closed).toBe(4400);
      expect(codeOf(host)).toBe('bad_message');
      await sleep(1_200);
      expect((await device(pc.id))?.client_version).toBe('1.0.0');
      expect((await stateOf(session)).session).toMatchObject({ status: 'active', version: 1 });
      expect(live().answers(pc.id)).toBe(false);
    },
  );
});
