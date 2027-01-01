import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { HOST_SOCKET_PATH, MANAGER_SOCKET_PATH } from '@club/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { HOST_TIMINGS } from '../../src/modules/devices/host-gateway.js';
import { ApiHarness, type SignedIn } from './api-harness.js';

/** P2-10: the host socket, heartbeats and the limits of PCs. */

let harness: ApiHarness;
let manager: SignedIn;
let macs = 0;
const sockets: WebSocket[] = [];

const nextMac = (): string => {
  const n = ++macs;
  return `02:00:00:10:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
};

beforeAll(async () => {
  harness = await ApiHarness.start();
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  manager = await harness.signedInOperator({
    assignments: [{ permissions: ['devices.manage'] }],
  });
});

afterAll(async () => {
  sockets.forEach((socket) => socket.terminate());
  await harness?.close();
});

async function newBranch(on = harness, as = manager) {
  const id = await on.createBranch();
  const reply = await on.request('POST', `/branches/${id}/setup-codes`, { token: as.token });
  expect(reply.status, reply.text).toBe(201);
  const key = (reply.json?.setupCode as string).split(':').pop() as string;
  return { id, key, codeId: reply.json?.id as string };
}

async function newPc(branch: { key: string }, on = harness) {
  const mac = nextMac();
  const body = { setupKey: branch.key, macAddress: mac, clientVersion: '1.0.0' };
  const added = await on.request('POST', '/devices/hello', { body });
  expect(added.status, added.text).toBe(200);
  const bootId = randomUUID();
  const reply = await on.request('POST', '/devices/token', { body: { ...body, bootId } });
  expect(reply.status, reply.text).toBe(200);
  return { id: added.json?.deviceId as string, bootId, token: reply.json?.accessToken as string };
}

type Pc = Awaited<ReturnType<typeof newPc>>;

const portOf = (on: ApiHarness): string => new URL(on.base).port;

function open(on = harness, path: string = HOST_SOCKET_PATH, headers: Record<string, string> = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${portOf(on)}${path}`, { headers });
  sockets.push(socket);
  const messages: { type: string; data: Record<string, unknown> }[] = [];
  socket.on('message', (data) =>
    messages.push(JSON.parse((data as Buffer).toString('utf8')) as (typeof messages)[number]),
  );
  const closed = new Promise<number>((resolve) => socket.once('close', resolve));
  const opened = new Promise<boolean>((resolve) => {
    socket.once('open', () => resolve(true));
    socket.once('error', () => resolve(false));
  });
  socket.on('error', () => undefined);
  // How and when the socket ended, to say why when one that should be open is not.
  const end: { at?: number; code?: number; reason?: string } = {};
  socket.once('close', (code, reason) =>
    Object.assign(end, { at: Date.now(), code, reason: reason.toString() }),
  );
  return {
    socket,
    end,
    messages,
    closed,
    opened,
    send: (message: unknown) => socket.send(JSON.stringify(message)),
  };
}

const authentication = (pc: Pc, accessToken = pc.token) => ({
  type: 'authenticate',
  accessToken,
  bootId: pc.bootId,
  clientVersion: '1.0.0',
});

async function connect(pc: Pc, on = harness) {
  const socket = open(on);
  expect(await socket.opened).toBe(true);
  socket.send(authentication(pc));
  await vi.waitFor(() => expect(socket.messages[0]?.type).toBe('host.authenticated'));
  return socket;
}

const heartbeat = (pc: Pc, over: Record<string, unknown> = {}) => ({
  type: 'heartbeat',
  bootId: pc.bootId,
  clientVersion: '1.0.0',
  ...over,
});

const device = async (id: string, on = harness) =>
  (
    await on.query(
      `SELECT computer_name, host(ip_address) AS ip, client_version, version,
              last_seen_at, last_seen_at > now() - interval '1 minute' AS fresh
       FROM devices WHERE id = $1`,
      [id],
    )
  )[0];

const codeOf = (socket: ReturnType<typeof open>) =>
  socket.messages.find((m) => m.type === 'connection.error')?.data.code;

describe('the host socket', () => {
  it('rule-10 accepts a device token and nothing else, beside the manager socket', async () => {
    const pc = await newPc(await newBranch());
    const accepted = await connect(pc);
    expect(accepted.messages[0]?.data).toMatchObject({ heartbeatIntervalSeconds: 10 });
    for (const token of [manager.token, 'nonsense']) {
      const socket = open();
      await socket.opened;
      socket.send(authentication(pc, token));
      expect(await socket.closed).toBe(4401);
      expect(codeOf(socket)).toBe('unauthenticated');
    }
    const staff = open(harness, MANAGER_SOCKET_PATH);
    expect(await staff.opened).toBe(true);
    staff.send({ type: 'authenticate', accessToken: pc.token });
    expect(await staff.closed).toBe(4401);
    expect(await open(harness, `${HOST_SOCKET_PATH}?access_token=x`).opened).toBe(false);
    expect(harness.capture.text).not.toContain(pc.token);
  });

  it('rule-01 stores what a heartbeat reports with the server time, and nothing else', async () => {
    const pc = await newPc(await newBranch());
    // No proxy is trusted here, so a forwarded address a client sends is not believed.
    const socket = open(harness, HOST_SOCKET_PATH, { 'x-forwarded-for': '203.0.113.7' });
    await socket.opened;
    socket.send(authentication(pc));
    await vi.waitFor(() => expect(socket.messages[0]?.type).toBe('host.authenticated'));
    await harness.query(
      `UPDATE devices SET last_seen_at = now() - interval '1 hour', computer_name = 'OLD',
         ip_address = '192.0.2.9', client_version = '0.9.0' WHERE id = $1`,
      [pc.id],
    );
    const before = await device(pc.id);
    socket.send(heartbeat(pc, { computerName: 'PC-SEVEN', clientVersion: '1.2.3' }));
    await vi.waitFor(() =>
      expect(socket.messages.map((m) => m.type)).toContain('connection.heartbeat'),
    );
    await vi.waitFor(async () => expect((await device(pc.id))?.computer_name).toBe('PC-SEVEN'), {
      timeout: 3_000,
    });
    expect(await device(pc.id)).toMatchObject({
      ip: '127.0.0.1',
      client_version: '1.2.3',
      fresh: true,
      version: before?.version,
    });
    // Without a name the stored one stays.
    socket.send(heartbeat(pc, { clientVersion: '1.2.4' }));
    await vi.waitFor(async () => expect((await device(pc.id))?.client_version).toBe('1.2.4'), {
      timeout: 3_000,
    });
    expect((await device(pc.id))?.computer_name).toBe('PC-SEVEN');
  });

  it.each(['block', 'remove'])(
    'rule-10 loses its connection within 5 s of a %s',
    async (action) => {
      const branch = await newBranch();
      const [pc, other] = [await newPc(branch), await newPc(branch)];
      const [socket, kept] = [await connect(pc), await connect(other)];
      const reply = await harness.request(
        'POST',
        `/branches/${branch.id}/devices/${pc.id}/${action}`,
        { token: manager.token, body: { version: 1 } },
      );
      expect(reply.status, reply.text).toBe(200);
      const since = Date.now();
      expect(await socket.closed).toBe(4410);
      expect(Date.now() - since).toBeLessThan(5_000);
      expect(codeOf(socket)).toBe(action === 'block' ? 'device_blocked' : 'device_removed');
      expect(kept.socket.readyState).toBe(WebSocket.OPEN);
      const again = open();
      await again.opened;
      again.send(authentication(pc));
      expect(await again.closed).toBe(4410);
    },
  );

  it('rule-10 is closed at once when its setup key is revoked, and only then', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const [pc, other] = [await newPc(a), await newPc(b)];
    const [socket, kept] = [await connect(pc), await connect(other)];
    const reply = await harness.request(
      'POST',
      `/branches/${a.id}/setup-codes/${a.codeId}/revoke`,
      { token: manager.token },
    );
    expect(reply.status).toBe(200);
    const since = Date.now();
    expect(await socket.closed).toBe(4401);
    // Well inside one round of the check.
    expect(Date.now() - since).toBeLessThan(1_000);
    expect(codeOf(socket)).toBe('setup_key_invalid');
    expect(kept.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('rule-10 is closed by the revocation itself, with no round of the check', async () => {
    const timings = HOST_TIMINGS as { sweepMs: number; staleMs: number };
    const saved = { sweepMs: timings.sweepMs, staleMs: timings.staleMs };
    Object.assign(timings, { sweepMs: 600_000, staleMs: 600_000 });
    let on: ApiHarness | undefined;
    try {
      on = await ApiHarness.start();
      await on.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
      const as = await on.signedInOperator({ assignments: [{ permissions: ['devices.manage'] }] });
      const branch = await newBranch(on, as);
      const socket = await connect(await newPc(branch, on), on);
      const reply = await on.request(
        'POST',
        `/branches/${branch.id}/setup-codes/${branch.codeId}/revoke`,
        { token: as.token },
      );
      expect(reply.status).toBe(200);
      expect(await socket.closed).toBe(4401);
      expect(codeOf(socket)).toBe('setup_key_invalid');
    } finally {
      await on?.close();
      Object.assign(timings, saved);
    }
  });

  it('logs the warnings of a PC without secrets, and lets them change nothing', async () => {
    const pc = await newPc(await newBranch());
    const socket = await connect(pc);
    socket.send({
      type: 'log',
      entries: [{ level: 'error', message: `pipe-marker password=hunter22 ${pc.token}` }],
    });
    socket.send({ type: 'command_result', commandId: randomUUID(), outcome: 'done' });
    socket.send({ type: 'recovery_used' });
    await vi.waitFor(() => expect(harness.capture.text).toContain('pipe-marker'));
    expect(harness.capture.text).not.toContain('hunter22');
    expect(harness.capture.text).not.toContain(pc.token);
    await sleep(50);
    expect(socket.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('takes 200 PCs back from one address, within the limits of the contract', async () => {
    const branch = await newBranch();
    const pcs: Pc[] = [];
    for (let i = 0; i < 200; i += 20) {
      pcs.push(...(await Promise.all(Array.from({ length: 20 }, () => newPc(branch)))));
    }
    const authenticatedAt = new Map<WebSocket, number>();
    /** As the client does: a refused connection is tried again after a random wait. */
    const back = async (pc: Pc) => {
      for (;;) {
        const socket = open();
        if (await socket.opened) {
          socket.send(authentication(pc));
          await vi.waitFor(() => expect(socket.messages.length).toBeGreaterThan(0), {
            timeout: 10_000,
          });
          if (socket.messages[0]?.type === 'host.authenticated') {
            authenticatedAt.set(socket.socket, Date.now());
            return socket;
          }
        }
        await sleep(50 + Math.random() * 300);
      }
    };
    const since = Date.now();
    const all = await Promise.all(pcs.map(back));
    const allBackMs = Date.now() - since;
    expect(allBackMs).toBeLessThan(60_000);
    // A manager still gets in, and the PCs stay over a round of the check. The wait is longer than
    // the trust a socket gets when it authenticates, so only later rounds can have kept it.
    // These PCs send no heartbeat: if all back takes about 24 s, the idle timeout closes the first
    // ones (4408).
    expect(await open(harness, MANAGER_SOCKET_PATH).opened).toBe(true);
    await sleep(HOST_TIMINGS.staleMs + 1_000);
    const notOpen = all.filter((s) => s.socket.readyState !== WebSocket.OPEN);
    // Says on a failure how the sockets ended; times are ms after the PCs started to connect.
    const ended = notOpen.map((s) => ({
      close: s.end.code,
      error: codeOf(s),
      authenticated: (authenticatedAt.get(s.socket) ?? since) - since,
      closed: s.end.at === undefined ? undefined : s.end.at - since,
    }));
    expect(
      notOpen,
      `all back in ${allBackMs} ms; first not open: ${JSON.stringify(ended.slice(0, 5))}`,
    ).toHaveLength(0);
  }, 120_000);

  it('rule-10 limits what one PC asks, and not the others', async () => {
    const on = await ApiHarness.start({
      pcConfig: { deviceRequestBurst: 3, deviceRequestsPerSecond: 1 },
    });
    try {
      await on.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
      const as = await on.signedInOperator({ assignments: [{ permissions: ['devices.manage'] }] });
      const branch = await newBranch(on, as);
      const [pc, other] = [await newPc(branch, on), await newPc(branch, on)];
      const me = (token: string) => on.request('GET', '/devices/me', { token });
      const replies = [];
      for (let i = 0; i < 6; i += 1) replies.push(await me(pc.token));
      expect(replies.slice(0, 3).map((r) => r.status)).toEqual([200, 200, 200]);
      const last = replies.at(-1);
      expect([last?.status, last?.json?.code]).toEqual([429, 'rate_limited']);
      expect(last?.headers.get('retry-after')).toBe('1');
      expect((await me(other.token)).status).toBe(200);
      const socket = open(on);
      await socket.opened;
      socket.send(authentication(pc));
      expect(await socket.closed).toBe(4429);
    } finally {
      sockets.forEach((socket) => socket.terminate());
      await on.close();
    }
  });
});
