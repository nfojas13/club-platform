import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { connect as connectTcp, type AddressInfo } from 'node:net';
import { HOST_SOCKET_PATH } from '@club/contracts';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { HostCheckRow, HostReport } from '../../db/host-repository.js';
import { Database } from '../../db/index.js';
import type { DevicesConfig } from './devices.config.js';
import { HOST_TIMINGS, HostGateway, timedInShare, type HostGatewayDeps } from './host-gateway.js';
import { LiveHosts } from './live-hosts.js';
import { PcShare } from './pc-share.js';
import { cleanPcText, PC_LOG_BURST, PcLog } from './host-log.js';

const branchId = randomUUID();
const setupKeyId = randomUUID();
/** The boot id of every token and message here: the two have to be equal. */
const bootId = randomUUID();
const running: { server: Server; gateway: HostGateway }[] = [];

afterEach(async () => {
  for (const { server, gateway } of running.splice(0)) {
    await gateway.stop();
    server.close();
  }
});

const row = (deviceId: string, over: Partial<HostCheckRow> = {}): HostCheckRow => ({
  deviceId,
  setupKeyId,
  branchId,
  status: 'active',
  keyLive: true,
  seated: true,
  ...over,
});

const answer = (found: HostCheckRow) =>
  Promise.resolve({ row: found, startedAt: performance.now() });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The token is the device id: what a token is worth is tested elsewhere. */
async function start(over: Partial<HostGatewayDeps> = {}) {
  const checks: number[] = [];
  const reports: HostReport[][] = [];
  const gateway = new HostGateway({
    verifyToken: (token) => ({
      claims: { deviceId: token, branchId, setupKeyId, bootId },
      expiresAtMs: Date.now() + 600_000,
    }),
    clock: () => new Date(),
    live: new LiveHosts(),
    recoveryUsed: () => Promise.resolve(),
    mayRead: () => true,
    check: (pairs) => {
      checks.push(pairs.length);
      return Promise.resolve(pairs.map((pair) => row(pair.deviceId)));
    },
    checkOne: (pair) => answer(row(pair.deviceId)),
    report: (batch) => {
      reports.push([...batch]);
      return Promise.resolve();
    },
    address: (ip) => ({ key: ip ?? '', ip: ip ?? null }),
    upgradeBurst: 1_000,
    upgradesPerSecond: 1_000,
    minClientVersion: '1.0.0',
    logger: pino({ level: 'silent' }),
    timings: { sweepMs: 50, staleMs: 300, loadMs: 100, reportMs: 30 },
    ...over,
  });
  const server = createServer();
  server.on('upgrade', (request, socket, head) =>
    gateway.upgrade(request, socket, head, '192.0.2.1'),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  gateway.start();
  running.push({ server, gateway });
  const port = (server.address() as AddressInfo).port;
  return { gateway, port, checks, reports };
}

function open(port: number, path = HOST_SOCKET_PATH, headers: Record<string, string> = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  const messages: { type: string; data: Record<string, unknown> }[] = [];
  socket.on('message', (data) =>
    messages.push(JSON.parse((data as Buffer).toString('utf8')) as (typeof messages)[number]),
  );
  const closed = new Promise<number>((resolve) => socket.once('close', resolve));
  const status = new Promise<number | 'opened'>((resolve) => {
    socket.once('open', () => resolve('opened'));
    socket.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      socket.terminate();
    });
    socket.on('error', () => undefined);
  });
  return {
    socket,
    messages,
    closed,
    status,
    send: (message: unknown) => socket.send(JSON.stringify(message)),
  };
}

const authenticate = (accessToken: string, clientVersion = '1.0.0') => ({
  type: 'authenticate',
  accessToken,
  bootId,
  clientVersion,
});

async function connect(port: number, deviceId: string = randomUUID()) {
  const pc = open(port);
  expect(await pc.status).toBe('opened');
  pc.send(authenticate(deviceId));
  await vi.waitFor(() => expect(pc.messages[0]?.type).toBe('host.authenticated'));
  return { ...pc, deviceId };
}

const errorOf = (pc: { messages: { type: string; data: Record<string, unknown> }[] }) =>
  pc.messages.find((m) => m.type === 'connection.error')?.data.code;

describe('the host socket', () => {
  it('checks every connected PC with one query per round', async () => {
    const on = await start();
    await Promise.all(Array.from({ length: 10 }, () => connect(on.port)));
    on.checks.length = 0;
    await vi.waitFor(() => expect(on.checks.length).toBeGreaterThanOrEqual(3));
    expect(on.checks.slice(1)).toEqual(on.checks.slice(1).map(() => 10));
  });

  const seated = (deviceId: string, staffLocked: boolean) =>
    row(deviceId, {
      seat: {
        serverTime: '2026-12-31T00:00:00Z',
        stationId: 'station',
        stationNumber: 1,
        stationName: 'PC-01',
        lockMode: 'follow_image',
        guestSignInEnabled: true,
        offlineTimeoutSeconds: 180,
        staffLocked,
        maintenance: false,
      },
    });
  const ofType = (pc: { messages: { type: string }[] }, type: string) =>
    pc.messages.filter((m) => m.type === type);
  const lockedIn = (pc: { messages: { type: string; data: Record<string, unknown> }[] }) =>
    pc.messages.filter((m) => m.type === 'host.seat_state').map((m) => m.data.staffLocked);
  /** A held check must not make the socket stale meanwhile. */
  const patient = { sweepMs: 50, staleMs: 5_000, loadMs: 1_000, reportMs: 30 };

  it('rule-01 keeps the newer state when a later authenticate read answers with an old one', async () => {
    let hold = false;
    let answerRound: (() => void) | undefined;
    let answerLate: (() => void) | undefined;
    let authenticates = 0;
    let staffLocked = false;
    const on = await start({
      timings: patient,
      // The held round starts first (it waits for a connection) and reads after the commit.
      check: (pairs) => {
        const read = () => pairs.map((pair) => seated(pair.deviceId, staffLocked));
        if (!hold) return Promise.resolve(read());
        hold = false;
        return new Promise((resolve) => (answerRound = () => resolve(read())));
      },
      // The second authenticate starts later, reads before the commit and answers last.
      checkOne: (pair) => {
        const read = { row: seated(pair.deviceId, staffLocked), startedAt: performance.now() };
        if (++authenticates === 1) return Promise.resolve(read);
        return new Promise((resolve) => (answerLate = () => resolve(read)));
      },
    });
    const pc = await connect(on.port);
    hold = true;
    await vi.waitFor(() => expect(answerRound).toBeDefined());
    pc.send(authenticate(pc.deviceId));
    await vi.waitFor(() => expect(answerLate).toBeDefined());
    staffLocked = true;
    answerRound?.();
    await vi.waitFor(() => expect(lockedIn(pc)).toEqual([false, true]));
    answerLate?.();
    await vi.waitFor(() => expect(ofType(pc, 'host.authenticated')).toHaveLength(2));
    await wait(200);
    expect(lockedIn(pc).slice(1)).not.toContain(false);
    expect(lockedIn(pc).at(-1)).toBe(true);
  });

  it('rule-01 sends config and state after an authenticate whose read was dropped', async () => {
    let authenticates = 0;
    let answerLate: (() => void) | undefined;
    let rounds = 0;
    const on = await start({
      check: (pairs) => {
        rounds += 1;
        return Promise.resolve(pairs.map((pair) => seated(pair.deviceId, false)));
      },
      checkOne: (pair) => {
        const read = { row: seated(pair.deviceId, false), startedAt: performance.now() };
        if (++authenticates === 1) return Promise.resolve(read);
        return new Promise((resolve) => (answerLate = () => resolve(read)));
      },
    });
    const pc = await connect(on.port);
    pc.send(authenticate(pc.deviceId));
    await vi.waitFor(() => expect(answerLate).toBeDefined());
    // A round that started after it returns first, so the authenticate read overlaps it.
    const before = rounds;
    await vi.waitFor(() => expect(rounds).toBeGreaterThan(before + 1));
    expect(ofType(pc, 'host.config')).toHaveLength(1);
    answerLate?.();
    await vi.waitFor(() => expect(ofType(pc, 'host.authenticated')).toHaveLength(2));
    await vi.waitFor(() => expect(ofType(pc, 'host.seat_state')).toHaveLength(2));
    expect(ofType(pc, 'host.config')).toHaveLength(2);
    await wait(200);
    expect(ofType(pc, 'host.seat_state')).toHaveLength(2);
  });

  it('rule-01 delivers a change the next round after a round that failed', async () => {
    let staffLocked = false;
    let fail = false;
    let failures = 0;
    const on = await start({
      check: (pairs) => {
        if (fail) {
          fail = false;
          failures += 1;
          return Promise.reject(new Error('no database'));
        }
        return Promise.resolve(pairs.map((pair) => seated(pair.deviceId, staffLocked)));
      },
      checkOne: (pair) => answer(seated(pair.deviceId, false)),
    });
    const pc = await connect(on.port);
    staffLocked = true;
    fail = true;
    await vi.waitFor(() => expect(lockedIn(pc)).toEqual([false, true]));
    expect(failures).toBe(1);
  });

  it('rule-01 never puts an older seat state over a newer one', async () => {
    let staffLocked = false;
    let answerLate: (() => void) | undefined;
    let authenticates = 0;
    const on = await start({
      check: (pairs) => Promise.resolve(pairs.map((pair) => seated(pair.deviceId, staffLocked))),
      // The second authenticate reads now, and answers when told to.
      checkOne: (pair) => {
        const late = { row: seated(pair.deviceId, staffLocked), startedAt: performance.now() };
        if (++authenticates === 1) return Promise.resolve(late);
        return new Promise((resolve) => (answerLate = () => resolve(late)));
      },
    });
    const pc = await connect(on.port);
    const states = () => pc.messages.filter((m) => m.type === 'host.seat_state');
    pc.send(authenticate(pc.deviceId));
    await vi.waitFor(() => expect(answerLate).toBeDefined());
    staffLocked = true;
    await vi.waitFor(() => expect(states()).toHaveLength(2));
    answerLate?.();
    await vi.waitFor(() =>
      expect(pc.messages.filter((m) => m.type === 'host.authenticated')).toHaveLength(2),
    );
    await vi.waitFor(() => expect(states()).toHaveLength(3));
    // The dropped read makes the next round send the newer state once more; the old one never.
    expect(states().map((m) => m.data.staffLocked)).toEqual([false, true, true]);
  });

  it('closes a socket that can no longer be checked', async () => {
    const on = await start({ check: () => new Promise<never>(() => undefined) });
    const pc = await connect(on.port);
    expect(await pc.closed).toBe(1013);
    expect(errorOf(pc)).toBe('unavailable');
  });

  it.each([
    [{ status: 'blocked' as const }, 'device_blocked', 4410],
    [{ status: 'removed' as const }, 'device_removed', 4410],
    [{ keyLive: false }, 'setup_key_invalid', 4401],
    [{ seated: false }, 'device_unknown', 4401],
    [{ branchId: randomUUID() }, 'device_unknown', 4401],
  ])('rule-10 refuses a PC with %o', async (over, code, close) => {
    const on = await start({ checkOne: (pair) => answer(row(pair.deviceId, over)) });
    const pc = open(on.port);
    await pc.status;
    pc.send(authenticate(randomUUID()));
    expect(await pc.closed).toBe(close);
    expect(errorOf(pc)).toBe(code);
  });

  it('refuses a client that is too old, at authenticate and at a heartbeat', async () => {
    const on = await start({ minClientVersion: '2.0.0' });
    const old = open(on.port);
    await old.status;
    old.send(authenticate(randomUUID(), '1.9.9'));
    expect(await old.closed).toBe(4426);
    const pc = open(on.port);
    await pc.status;
    pc.send(authenticate(randomUUID(), '2.0.0'));
    await vi.waitFor(() => expect(pc.messages).toHaveLength(1));
    pc.send({ type: 'heartbeat', bootId, clientVersion: '1.0.0' });
    expect(await pc.closed).toBe(4426);
  });

  it('accepts a later token of the same PC only', async () => {
    const on = await start();
    const pc = await connect(on.port);
    pc.send(authenticate(pc.deviceId));
    await vi.waitFor(() => expect(pc.messages).toHaveLength(2));
    pc.send(authenticate(randomUUID()));
    expect(await pc.closed).toBe(4401);
  });

  it('rule-10 asks the per PC limit before the database', async () => {
    const checkOne = vi.fn();
    const on = await start({ mayRead: () => false, checkOne });
    const pc = open(on.port);
    await pc.status;
    pc.send(authenticate(randomUUID()));
    expect(await pc.closed).toBe(4429);
    expect(checkOne).not.toHaveBeenCalled();
  });

  it('rule-10 takes nothing from a PC before it authenticates, or with another shape', async () => {
    const on = await start();
    const early = open(on.port);
    await early.status;
    early.send({ type: 'heartbeat', bootId: randomUUID(), clientVersion: '1.0.0' });
    expect(await early.closed).toBe(4401);
    const pc = await connect(on.port);
    pc.send({ type: 'heartbeat', bootId: randomUUID(), clientVersion: '1.0.0', deviceId: 'x' });
    expect(await pc.closed).toBe(4400);
    const big = await connect(on.port);
    big.socket.send('x'.repeat(40_000));
    expect(await big.closed).toBe(1009);
  });

  it('limits messages, silence and the time to authenticate', async () => {
    const on = await start({
      limits: { messageBurst: 3, messagesPerSecond: 0, idleTimeoutMs: 150, authTimeoutMs: 100 },
    });
    const silent = open(on.port);
    expect(await silent.closed).toBe(4408);
    const quiet = await connect(on.port);
    expect(await quiet.closed).toBe(4408);
    const loud = await connect(on.port);
    for (let i = 0; i < 3; i += 1) loud.send({ type: 'recovery_used' });
    expect(await loud.closed).toBe(4429);
  });

  it('limits sockets per address, with and without a token', async () => {
    const on = await start({
      limits: { maxUnauthenticatedSocketsPerAddress: 1, maxSocketsPerAddress: 2 },
    });
    const first = open(on.port);
    await first.status;
    expect(await open(on.port).closed).toBe(1013);
    first.send(authenticate(randomUUID()));
    await vi.waitFor(() => expect(first.messages).toHaveLength(1));
    await connect(on.port);
    expect(await open(on.port).closed).toBe(1013);
  });

  it.each([[{ maxSockets: 1 }], [{ maxUnauthenticatedSockets: 1 }]])(
    'limits sockets in total: %o',
    async (limits) => {
      const on = await start({ limits });
      await open(on.port).status;
      expect(await open(on.port).closed).toBe(1013);
    },
  );

  it('refuses a query string, a browser and too many upgrades', async () => {
    const on = await start({ upgradeBurst: 3, upgradesPerSecond: 0.001 });
    expect(await open(on.port, `${HOST_SOCKET_PATH}?token=x`).status).toBe(404);
    expect(await open(on.port, HOST_SOCKET_PATH, { origin: 'https://a.test' }).status).toBe(403);
    expect(await open(on.port).status).toBe('opened');
    expect(await open(on.port).status).toBe(429);
  });

  it('writes what was reported together when it stops, and keeps a name sent earlier', async () => {
    const on = await start({
      timings: { sweepMs: 50, staleMs: 5_000, loadMs: 100, reportMs: 600_000 },
    });
    const pc = await connect(on.port);
    pc.send({ type: 'heartbeat', bootId, clientVersion: '1.0.1', computerName: 'A' });
    pc.send({ type: 'heartbeat', bootId, clientVersion: '1.0.2' });
    await vi.waitFor(() => expect(pc.messages).toHaveLength(3));
    expect(on.reports).toEqual([]);
    await on.gateway.stop();
    expect(on.reports).toEqual([
      [
        {
          deviceId: pc.deviceId,
          computerName: 'A',
          ipAddress: '192.0.2.1',
          clientVersion: '1.0.2',
        },
      ],
    ]);
  });

  it('writes reports while it runs', async () => {
    const on = await start();
    await connect(on.port);
    await vi.waitFor(() => expect(on.reports).toHaveLength(1));
  });

  it('rule-10 keeps the 5 s limit and lets a check take loadMs', () => {
    const { sweepMs, loadMs, staleMs } = HOST_TIMINGS;
    expect(sweepMs + 2 * loadMs).toBeLessThan(staleMs);
    expect(staleMs).toBeLessThan(5_000);
  });

  it('keeps healthy sockets while every check is slow but within loadMs', async () => {
    let checks = 0;
    const on = await start({
      timings: { sweepMs: 50, staleMs: 600, loadMs: 200, reportMs: 30 },
      check: async (pairs) => {
        await wait(200);
        checks += 1;
        return pairs.map((pair) => row(pair.deviceId));
      },
    });
    const pc = await connect(on.port);
    await vi.waitFor(() => expect(checks).toBeGreaterThanOrEqual(5), { timeout: 5_000 });
    expect(pc.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('asks only once while a check hangs, and still closes at staleMs', async () => {
    const check = vi.fn(() => new Promise<never>(() => undefined));
    const on = await start({ check });
    const pc = await connect(on.port);
    expect(await pc.closed).toBe(1013);
    const later = await connect(on.port);
    expect(await later.closed).toBe(1013);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('takes the time of a check after the wait for a place in the share', async () => {
    const client = {
      query: () => Promise.resolve({ rows: [] }),
      release: () => undefined,
      on: () => undefined,
      removeListener: () => undefined,
      off: () => undefined,
    };
    const pool = { connect: () => Promise.resolve(client), on: () => undefined };
    const database = new Database(
      pool as unknown as ConstructorParameters<typeof Database>[0],
      pino({ level: 'silent' }),
      1,
    );
    const share = new PcShare(database, { maxWaiting: 10, waitMs: 4_000 } as DevicesConfig);
    let free = (): void => undefined;
    const held = new Promise<void>((resolve) => (free = resolve));
    // Every place of the PCs' share is taken.
    const holders = Array.from({ length: 4 }, () =>
      share.run(() => database.withTransaction({ isolation: 'read committed' }, () => held)),
    );
    const check = timedInShare(share, database, () => Promise.resolve('row'));
    await wait(100);
    const freedAt = performance.now();
    free();
    const { startedAt } = await check;
    expect(startedAt).toBeGreaterThanOrEqual(freedAt);
    await Promise.all(holders);
  });

  it('rule-10 closes when the token ends, unless a later one was sent', async () => {
    const on = await start({
      verifyToken: (token) => {
        const [deviceId = '', ms] = token.split('/');
        return {
          claims: { deviceId, branchId, setupKeyId, bootId },
          expiresAtMs: Date.now() + Number(ms),
        };
      },
    });
    const [ending, renewed] = [randomUUID(), randomUUID()];
    const first = await connect(on.port, `${ending}/300`);
    const second = await connect(on.port, `${renewed}/300`);
    second.send(authenticate(`${renewed}/60000`));
    expect(await first.closed).toBe(4401);
    expect(errorOf(first)).toBe('unauthenticated');
    await wait(200);
    expect(second.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('closes a PC that sends heartbeats and does not read', async () => {
    const lines: string[] = [];
    const on = await start({
      logger: pino({ level: 'warn' }, { write: (line: string) => void lines.push(line) }),
      limits: { messageBurst: 1_000_000 },
    });
    const pc = await connect(on.port);
    pc.socket.pause();
    const beat = { type: 'heartbeat', bootId, clientVersion: '1.0.0' };
    const slow = () => lines.some((line) => line.includes('host_socket_slow'));
    for (let sent = 0; sent < 200_000 && !slow(); sent += 1_000) {
      for (let i = 0; i < 1_000; i += 1) pc.send(beat);
      await wait(5);
    }
    await vi.waitFor(() => expect(slow()).toBe(true), { timeout: 10_000 });
    pc.socket.resume();
    expect([1006, 1013]).toContain(await pc.closed);
  }, 30_000);

  // A raw client, which never reads what comes back; `ws` as a client would answer for itself.
  it('ends the connection of a PC that sends pings and does not read', async () => {
    // Nothing else may end it during the test.
    const on = await start({
      limits: { messageBurst: 1_000_000, authTimeoutMs: 60_000, idleTimeoutMs: 60_000 },
    });
    const tcp = connectTcp(on.port, '127.0.0.1');
    tcp.on('error', () => undefined);
    const closed = new Promise<void>((resolve) => tcp.once('close', () => resolve()));
    tcp.pause();
    tcp.write(
      [
        `GET ${HOST_SOCKET_PATH} HTTP/1.1`,
        'Host: a.test',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '\r\n',
      ].join('\r\n'),
    );
    await wait(100);
    // A client's frame is masked; with a mask of zeros the payload stays as it is.
    const ping = Buffer.concat([Buffer.from([0x89, 0x80 | 125, 0, 0, 0, 0]), Buffer.alloc(125)]);
    const pings = Buffer.concat(Array.from({ length: 1_000 }, () => ping));
    for (let sent = 0; sent < 200 && !tcp.destroyed; sent += 1) {
      tcp.write(pings);
      await wait(10);
    }
    tcp.resume();
    await closed;
  }, 20_000);

  it('says goodbye to every socket when the server stops', async () => {
    const on = await start();
    const pc = await connect(on.port);
    await on.gateway.stop();
    expect(await pc.closed).toBe(1001);
  });
});

describe('one live socket per PC', () => {
  it('pings the PCs, and counts an answer as hearing from one', async () => {
    const live = new LiveHosts();
    const heard = vi.spyOn(live, 'heard');
    const on = await start({
      live,
      timings: { sweepMs: 50, staleMs: 5_000, loadMs: 100, reportMs: 30, pingMs: 30 },
    });
    const pc = await connect(on.port);
    await vi.waitFor(() => expect(heard.mock.calls.length).toBeGreaterThanOrEqual(3));
    expect(heard.mock.calls[0]).toEqual([pc.deviceId, expect.any(String)]);
    pc.socket.close();
    await vi.waitFor(() => expect(live.answers(pc.deviceId)).toBe(false));
  });

  it('keeps the first socket when a second one claims the PC before its check ends', async () => {
    const live = new LiveHosts();
    const connected = vi.spyOn(live, 'connected');
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const claims: string[] = [];
    const on = await start({
      live,
      timings: { sweepMs: 50, staleMs: 5_000, loadMs: 100, reportMs: 30 },
      // As `admitHost`: the claim is made inside, and the check ends later.
      checkOne: async (identity, claim) => {
        const claimed = claim();
        claims.push(claimed);
        if (claimed === 'claimed') await held;
        return { ...(await answer(row(identity.deviceId))), duplicate: claimed === 'duplicate' };
      },
    });
    const deviceId = randomUUID();
    const [first, second] = [open(on.port), open(on.port)];
    await Promise.all([first.status, second.status]);
    first.send(authenticate(deviceId));
    await vi.waitFor(() => expect(claims).toEqual(['claimed']));
    second.send(authenticate(deviceId));
    expect(await second.closed).toBe(4409);
    expect(errorOf(second)).toBe('duplicate_device');
    release();
    await vi.waitFor(() => expect(first.messages[0]?.type).toBe('host.authenticated'));
    expect(connected).toHaveBeenCalledTimes(1);
  });

  it('does not tell of a socket that closed while it was checked', async () => {
    const live = new LiveHosts();
    const connected = vi.spyOn(live, 'connected');
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const check = vi.fn(async (identity: { deviceId: string }) => {
      await held;
      return answer(row(identity.deviceId));
    });
    const on = await start({ live, checkOne: check });
    const pc = open(on.port);
    await pc.status;
    pc.send(authenticate(randomUUID()));
    await vi.waitFor(() => expect(check).toHaveBeenCalled());
    pc.socket.close();
    await pc.closed;
    await wait(50);
    release();
    await wait(50);
    expect(connected).not.toHaveBeenCalled();
  });
});

describe('warnings of a PC', () => {
  it('rule-10 keeps credentials and control characters out, and ids in', () => {
    const id = '0198c2f0-1111-7222-8333-944444444444';
    const key = 'Zm9vYmFy'.repeat(6);
    const text = cleanPcText(`failed\r\nfor ${id}: password=hunter22 ${key} CLUB1:a.test:${key}`);
    expect(text).toContain(id);
    expect(text).not.toMatch(/hunter22|Zm9vYmFy|[\r\n]/);
  });

  it('limits each PC and counts what was left out', () => {
    const lines: Record<string, unknown>[] = [];
    const log = new PcLog(
      pino(
        {},
        { write: (line: string) => lines.push(JSON.parse(line) as Record<string, unknown>) },
      ),
    );
    const entry = { level: 'error' as const, message: 'the pipe failed' };
    const pc = { deviceId: 'a', branchId };
    log.write(
      pc,
      Array.from({ length: PC_LOG_BURST + 5 }, () => entry),
    );
    expect(lines).toHaveLength(PC_LOG_BURST);
    expect(lines[0]).toMatchObject({ level: 40, pcLevel: 'error', deviceId: 'a' });
    log.write({ deviceId: 'b', branchId }, [entry]);
    expect(lines).toHaveLength(PC_LOG_BURST + 1);
  });
});
