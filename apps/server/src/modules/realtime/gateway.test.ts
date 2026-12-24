import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MANAGER_SOCKET_PATH, SOCKET_LIMITS } from '@club/contracts';
import { buildGrants } from '@club/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { captureLogger } from '../../../test/helpers.js';
import { SocketClient } from '../../../test/socket-client.js';
import { PermissionSnapshot } from '../../auth/permissions/index.js';
import type { ListenerHandlers } from '../../db/realtime.js';
import type { AccessTokenClaims } from '../auth/index.js';
import {
  GATEWAY_TIMINGS,
  ManagerGateway,
  type GatewayDeps,
  type GatewayTimings,
} from './gateway.js';

const BRANCH = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c01';
const OTHER = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c02';
const OPERATOR = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c03';
const SESSION = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c04';
const REQUEST = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c05';
const TOPIC = `branch:${BRANCH}`;
const ORIGIN = 'https://manager.example.com';

const snapshot = (keys: string[], password = { changeRequired: false, expired: false }) =>
  new PermissionSnapshot(
    OPERATOR,
    buildGrants(new Set(keys), [{ branchId: BRANCH, systemKey: null, keys }]),
    password,
  );

/** The production timings at a tenth, so that a change of their ratios is tested. */
const TIMINGS = Object.fromEntries(
  Object.entries(GATEWAY_TIMINGS).map(([name, ms]) => [name, (ms as number) / 10]),
) as unknown as GatewayTimings;

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

async function start(overrides: Partial<GatewayDeps> = {}) {
  const state = {
    access: snapshot(['branches.view']) as PermissionSnapshot | undefined,
    reason: undefined as string | undefined,
    listener: undefined as ListenerHandlers | undefined,
  };
  const { logger, capture } = captureLogger();
  // A token is its claims as JSON; anything else does not verify.
  const gateway = new ManagerGateway({
    allowedOrigins: [ORIGIN],
    verifyToken: (token) => {
      try {
        return JSON.parse(token) as AccessTokenClaims;
      } catch {
        return undefined;
      }
    },
    clock: () => new Date(),
    loadFor: () => Promise.resolve(state.access),
    existingBranches: (ids) => Promise.resolve(new Set(ids.filter((id) => id !== OTHER))),
    revocationReason: () => Promise.resolve(state.reason),
    ping: () => Promise.resolve(true),
    createListener: (handlers) => {
      state.listener = handlers;
      return {
        start: () => Promise.resolve(handlers.up()),
        stop: () => Promise.resolve(),
      };
    },
    clientAddress: (request) => String(request.headers['x-test-address'] ?? '127.0.0.1'),
    logger,
    timings: TIMINGS,
    ...overrides,
  });
  const server: Server = createServer();
  await gateway.start();
  server.on('upgrade', gateway.upgrade);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  stop = async () => {
    await gateway.stop();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return { gateway, port, state, capture, open: () => SocketClient.open(port) };
}

const token = (claims: Partial<AccessTokenClaims> = {}): string =>
  JSON.stringify({
    sub: OPERATOR,
    sid: SESSION,
    av: 1,
    iat: 0,
    exp: Math.floor(Date.now() / 1000) + 900,
    ...claims,
  });

const notification = JSON.stringify({
  id: REQUEST,
  type: 'branch.updated',
  v: 1,
  branchId: BRANCH,
  occurredAt: '2026-12-24T06:00:00.000Z',
  data: { branchId: BRANCH, version: 2 },
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function signedIn(g: Awaited<ReturnType<typeof start>>) {
  const client = await g.open();
  expect((await client.authenticate(token())).type).toBe('connection.authenticated');
  return client;
}

async function closedWith(client: SocketClient, code: string, status: number) {
  expect((await client.next(8_000)).data).toEqual({ code });
  expect(await client.closed).toBe(status);
}

describe('the upgrade', () => {
  it('takes the exact path only, and only allowed origins or none', async () => {
    const g = await start();
    const refused = (path: string, headers = {}) => SocketClient.refusal(g.port, path, headers);
    expect(await refused(`${MANAGER_SOCKET_PATH}?token=x`)).toBe(404);
    expect(await refused(`${MANAGER_SOCKET_PATH}/`)).toBe(404);
    for (const origin of ['https://evil.example.com', 'null']) {
      expect(await refused(MANAGER_SOCKET_PATH, { origin })).toBe(403);
    }
    expect(await refused(MANAGER_SOCKET_PATH, { origin: ORIGIN })).toBe('opened');
    expect(await refused(MANAGER_SOCKET_PATH)).toBe('opened');
  });

  it('refuses every browser when no origin is listed', async () => {
    const g = await start({ allowedOrigins: [] });
    expect(await SocketClient.refusal(g.port, MANAGER_SOCKET_PATH, { origin: ORIGIN })).toBe(403);
  });
});

describe('messages', () => {
  it.each([
    ['not JSON', '{', 'bad_message', 4400],
    ['an unknown type', { type: 'nope' }, 'bad_message', 4400],
    ['an unknown field', { type: 'heartbeat', extra: 1 }, 'bad_message', 4400],
    ['a message before authenticate', { type: 'heartbeat' }, 'unauthenticated', 4401],
    ['a bad token', { type: 'authenticate', accessToken: 'nonsense' }, 'unauthenticated', 4401],
  ])('closes on %s', async (_name, message, code, status) => {
    const client = await (await start()).open();
    client.send(message);
    await closedWith(client, code, status);
  });

  it('closes on a binary frame and on a message that is too large', async () => {
    const g = await start();
    const binary = await g.open();
    binary.socket.send(Buffer.from('{"type":"heartbeat"}'), { binary: true });
    await closedWith(binary, 'bad_message', 4400);
    const large = await g.open();
    large.send('x'.repeat(SOCKET_LIMITS.maxMessageBytes + 1));
    expect(await large.closed).toBe(1009);
  });

  it('closes a socket that sends too fast, and logs no frame', async () => {
    const g = await start();
    const client = await signedIn(g);
    for (let i = 0; i < SOCKET_LIMITS.messageBurst + 1; i++) client.send({ type: 'heartbeat' });
    expect(await client.closed).toBe(4429);
    expect(g.capture.text).not.toContain(SESSION);
  });

  it('closes a socket that never authenticates', { timeout: 10_000 }, async () => {
    const client = await (await start()).open();
    await closedWith(client, 'timeout', 4408);
  });
});

describe('authentication', () => {
  it('refuses a password-change token and a temporary password', async () => {
    const g = await start();
    const scoped = await g.open();
    scoped.send({ type: 'authenticate', accessToken: token({ scp: 'password_change' }) });
    await closedWith(scoped, 'password_change_required', 4403);
    g.state.access = snapshot([], { changeRequired: false, expired: true });
    const temporary = await g.open();
    temporary.send({ type: 'authenticate', accessToken: token() });
    await closedWith(temporary, 'password_change_required', 4403);
  });

  it('takes a new token of the same session only', async () => {
    const g = await start();
    const client = await signedIn(g);
    expect((await client.authenticate(token({ av: 2 }))).type).toBe('connection.authenticated');
    client.send({ type: 'authenticate', accessToken: token({ sid: OTHER }) });
    await closedWith(client, 'unauthenticated', 4401);
  });

  it('closes when the token expires', async () => {
    const client = await (await start()).open();
    await client.authenticate(token({ exp: Math.floor(Date.now() / 1000) + 1 }));
    await closedWith(client, 'unauthenticated', 4401);
  });

  it('limits the sockets of one session', async () => {
    const g = await start();
    for (let i = 0; i < SOCKET_LIMITS.maxSocketsPerSession; i++) await signedIn(g);
    const extra = await g.open();
    extra.send({ type: 'authenticate', accessToken: token() });
    await closedWith(extra, 'unavailable', 1013);
  });

  it('limits the sockets of one operator over all sessions', async () => {
    const g = await start({ limits: { maxSocketsPerOperator: 3, maxSocketsPerSession: 2 } });
    const as = async (sid: string) => {
      const client = await g.open();
      return { client, reply: await client.authenticate(token({ sid })) };
    };
    for (const sid of [SESSION, SESSION, OTHER]) {
      expect((await as(sid)).reply.type).toBe('connection.authenticated');
    }
    const { client, reply } = await as(BRANCH);
    expect(reply.data).toEqual({ code: 'unavailable' });
    expect(await client.closed).toBe(1013);
  });

  it('has the contract number of sockets per operator', async () => {
    const g = await start();
    const sessions = [SESSION, OTHER, BRANCH];
    for (let i = 0; i < SOCKET_LIMITS.maxSocketsPerOperator; i++) {
      const client = await g.open();
      const reply = await client.authenticate(token({ sid: sessions[i % 3] as string }));
      expect(reply.type).toBe('connection.authenticated');
    }
    const extra = await g.open();
    extra.send({ type: 'authenticate', accessToken: token({ sid: REQUEST }) });
    await closedWith(extra, 'unavailable', 1013);
  });
});

describe('limits by client address', () => {
  const from = (port: number, address: string) =>
    SocketClient.open(port, { 'x-test-address': address });

  it('limits the unauthenticated sockets of one address, not those of another', async () => {
    const g = await start();
    for (let i = 0; i < SOCKET_LIMITS.maxUnauthenticatedSocketsPerAddress; i++) {
      await from(g.port, 'a');
    }
    await closedWith(await from(g.port, 'a'), 'unavailable', 1013);
    const other = await from(g.port, 'b');
    expect((await other.authenticate(token())).type).toBe('connection.authenticated');
  });

  it('limits the unauthenticated sockets of all addresses together', async () => {
    const g = await start({ limits: { maxUnauthenticatedSockets: 2 } });
    await from(g.port, 'a');
    await from(g.port, 'b');
    await closedWith(await from(g.port, 'c'), 'unavailable', 1013);
  });

  it('answers 429 to too many upgrades of one address, refused ones included', async () => {
    const g = await start({ limits: { upgradeBurstPerAddress: 3 } });
    const refused = (path: string, address = 'a', origin = ORIGIN) =>
      SocketClient.refusal(g.port, path, { origin, 'x-test-address': address });
    expect(await refused(MANAGER_SOCKET_PATH, 'a', 'https://evil.example.com')).toBe(403);
    expect(await refused(`${MANAGER_SOCKET_PATH}?x`)).toBe(404);
    expect(await refused(MANAGER_SOCKET_PATH)).toBe('opened');
    expect(await refused(MANAGER_SOCKET_PATH)).toBe(429);
    expect(await refused(MANAGER_SOCKET_PATH, 'b')).toBe('opened');
  });

  it('counts unasked pongs in the rate', async () => {
    const client = await signedIn(await start());
    for (let i = 0; i < SOCKET_LIMITS.messageBurst + 1; i++) client.socket.pong();
    expect(await client.closed).toBe(4429);
  });
});

describe('topics and events', () => {
  it('gives the same refusal for every topic that cannot be had', async () => {
    const g = await start();
    const client = await signedIn(g);
    const bad = [`branch:${OTHER}`, `branch:${BRANCH.toUpperCase()}`, `${TOPIC}:map`, 'x'];
    const reply = await client.subscribe(REQUEST, [TOPIC, ...bad]);
    expect(reply.data).toEqual({
      requestId: REQUEST,
      topics: [TOPIC],
      refused: bad.map((topic) => ({ topic, code: 'topic_unavailable' })),
    });
  });

  it('delivers to subscribers only, and drops a topic that is no longer allowed', async () => {
    const g = await start();
    const subscriber = await signedIn(g);
    const idle = await signedIn(g);
    await subscriber.subscribe(REQUEST, [TOPIC]);
    g.state.listener?.notification('not json');
    g.state.listener?.notification(notification);
    expect((await subscriber.next()).type).toBe('branch.updated');
    g.state.access = snapshot([]);
    expect((await subscriber.next()).data).toEqual({
      topics: [],
      refused: [{ topic: TOPIC, code: 'topic_unavailable' }],
    });
    g.state.listener?.notification(notification);
    idle.send({ type: 'heartbeat' });
    expect((await idle.next()).type).toBe('connection.heartbeat');
    subscriber.send({ type: 'heartbeat' });
    expect((await subscriber.next()).type).toBe('connection.heartbeat');
  });

  it('tells a revoked session why, and closes it', async () => {
    const g = await start();
    const client = await signedIn(g);
    g.state.reason = 'signed_out';
    g.state.access = undefined;
    const revoked = await client.next();
    expect([revoked.type, revoked.data]).toEqual([
      'operator_session.revoked',
      { sessionId: SESSION, reason: 'signed_out' },
    ]);
    await closedWith(client, 'unauthenticated', 4401);
  });
});

describe('fail closed', () => {
  it('closes every socket when a check hangs, and refuses new ones', async () => {
    let hang = false;
    const g = await start({
      loadFor: () => (hang ? new Promise(() => undefined) : Promise.resolve(snapshot([]))),
      ping: () => (hang ? new Promise(() => undefined) : Promise.resolve(true)),
    });
    const client = await signedIn(g);
    hang = true;
    await closedWith(client, 'unavailable', 1013);
    await closedWith(await g.open(), 'unavailable', 1013);
  });

  it('closes every socket while the checks fail', async () => {
    let fail = false;
    const g = await start({
      loadFor: () => (fail ? Promise.reject(new Error('down')) : Promise.resolve(snapshot([]))),
    });
    const client = await signedIn(g);
    fail = true;
    await closedWith(client, 'unavailable', 1013);
  });

  it('closes only the session whose read always fails', async () => {
    const g = await start({
      loadFor: ({ sessionId }) =>
        sessionId === OTHER && failing
          ? Promise.reject(new Error('broken row'))
          : Promise.resolve(snapshot([])),
    });
    let failing = false;
    const [broken, healthy] = [await g.open(), await g.open()];
    await broken.authenticate(token({ sid: OTHER }));
    await healthy.authenticate(token());
    failing = true;
    await closedWith(broken, 'unavailable', 1013);
    await sleep(TIMINGS.staleMs * 1.75);
    healthy.send({ type: 'heartbeat' });
    expect((await healthy.next()).type).toBe('connection.heartbeat');
  });

  it('goes on checking when one read hangs for ever', async () => {
    let revoked = false;
    let hanging = false;
    const g = await start({
      loadFor: ({ sessionId }) => {
        if (sessionId === OTHER && hanging) return new Promise(() => undefined);
        return Promise.resolve(revoked ? undefined : snapshot([]));
      },
    });
    const [stuck, healthy] = [await g.open(), await g.open()];
    await stuck.authenticate(token({ sid: OTHER }));
    await healthy.authenticate(token());
    hanging = true;
    await closedWith(stuck, 'unavailable', 1013);
    revoked = true;
    await closedWith(healthy, 'unauthenticated', 4401);
  });

  it('keeps the healthy session when many reads hang at once', async () => {
    let hanging = false;
    const g = await start({
      loadFor: ({ sessionId }) =>
        hanging && sessionId !== SESSION
          ? new Promise(() => undefined)
          : Promise.resolve(snapshot([])),
    });
    const healthy = await signedIn(g);
    const stuck = [];
    for (let i = 0; i < 12; i++) {
      const client = await g.open();
      const sid = `0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4d${String(i).padStart(2, '0')}`;
      await client.authenticate(token({ sid }));
      stuck.push(client);
    }
    hanging = true;
    for (const client of stuck) await closedWith(client, 'unavailable', 1013);
    await sleep(TIMINGS.staleMs * 1.25);
    healthy.send({ type: 'heartbeat' });
    expect((await healthy.next()).type).toBe('connection.heartbeat');
    expect(g.capture.text).not.toContain('realtime_check_stale');
  });

  // Within the read deadline, but too old for the 4 s rule by the time the next one is back.
  it.each([TIMINGS.staleMs / 2 + 10, TIMINGS.loadMs - 10])(
    'closes only a session whose reads take %i ms',
    async (ms) => {
      let slow = false;
      const g = await start({
        loadFor: async ({ sessionId }) => {
          if (slow && sessionId === OTHER) await sleep(ms);
          return snapshot([]);
        },
      });
      const [sick, healthy] = [await g.open(), await g.open()];
      await sick.authenticate(token({ sid: OTHER }));
      await healthy.authenticate(token());
      slow = true;
      await closedWith(sick, 'unavailable', 1013);
      await sleep(TIMINGS.staleMs * 1.25);
      healthy.send({ type: 'heartbeat' });
      expect((await healthy.next()).type).toBe('connection.heartbeat');
    },
  );

  it('accepts sockets again after reads that hung', async () => {
    let hanging = false;
    let down = false;
    const g = await start({
      loadFor: () => (hanging ? new Promise(() => undefined) : Promise.resolve(snapshot([]))),
      ping: () => Promise.resolve(!down),
    });
    const client = await signedIn(g);
    hanging = down = true;
    await closedWith(client, 'unavailable', 1013);
    hanging = down = false;
    await sleep(TIMINGS.staleMs);
    await signedIn(g);
  });

  it('refuses a subscribe that was read too slowly', async () => {
    const g = await start({
      existingBranches: async (ids) => {
        await sleep(TIMINGS.sweepMs * 1.15);
        return new Set(ids);
      },
    });
    const client = await signedIn(g);
    client.send({ type: 'subscribe', requestId: REQUEST, topics: [TOPIC] });
    await closedWith(client, 'unavailable', 1013);
  });

  it('refuses a topic whose permission a newer check saw removed', async () => {
    let reads = 0;
    let lookups = 0;
    let access = snapshot(['branches.view']);
    let release = () => {};
    let held = () => {};
    const lookingUp = new Promise<void>((resolve) => (held = resolve));
    const g = await start({
      loadFor: () => {
        reads += 1;
        return Promise.resolve(access);
      },
      existingBranches: async (ids) => {
        lookups += 1;
        if (lookups === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
            held();
          });
        }
        return new Set(ids);
      },
    });
    const client = await signedIn(g);
    // Shortly before the next check of the session, so that the subscribe stays under sweepMs.
    await sleep(TIMINGS.sweepMs * 0.6);
    client.send({ type: 'subscribe', requestId: REQUEST, topics: [TOPIC] });
    await lookingUp;
    access = snapshot([]);
    const before = reads;
    while (reads === before) await sleep(5);
    await sleep(5);
    release();
    expect((await client.next()).data).toEqual({
      requestId: REQUEST,
      topics: [],
      refused: [{ topic: TOPIC, code: 'topic_unavailable' }],
    });
    // It was read again, not refused as slow.
    expect(lookups).toBe(2);
  });

  it('closes every socket while it is not listening', async () => {
    const g = await start();
    const client = await signedIn(g);
    g.state.listener?.down();
    await closedWith(client, 'unavailable', 1013);
    await closedWith(await g.open(), 'unavailable', 1013);
    g.state.listener?.up();
    await signedIn(g);
  });

  it('closes with 1001 when the server stops', async () => {
    const g = await start();
    const client = await signedIn(g);
    await g.gateway.stop();
    expect(await client.closed).toBe(1001);
  });
});
