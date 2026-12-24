import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from './client.js';
import { createRealtime, type RealtimeStatus } from './realtime.js';
import { browser, envelope, FakeServer, FakeSocket } from './test/fake.js';

let server: FakeServer;
let sockets: FakeSocket[];

beforeEach(() => {
  vi.useFakeTimers();
  server = new FakeServer();
  sockets = [];
});
afterEach(() => vi.useRealTimers());

async function connected(random = () => 1) {
  const client = createApiClient({
    baseUrl: '/api/v1',
    auth: { platform: 'web', lock: browser().lock },
    fetch: server.fetch,
  });
  await client.session.signIn({ username: 'ana', password: 'correct horse battery' });
  const events: string[] = [];
  const statuses: RealtimeStatus[] = [];
  const onResync = vi.fn();
  const onRefused = vi.fn();
  const realtime = createRealtime({
    session: client.session,
    url: 'wss://club.example/ws/v1/manager',
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    onEvent: (event) => events.push(event.type),
    onResync,
    onRefused,
    onStatus: (status) => statuses.push(status),
    random,
  });
  realtime.start();
  await vi.advanceTimersByTimeAsync(0);
  return { client, realtime, events, statuses, onResync, onRefused };
}

const last = () => sockets.at(-1) as FakeSocket;
const open = () => last().accept();
const drop = (code?: number) => last().onclose?.({ code });
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const types = (socket = last()) => socket.sent.map((_, i) => socket.message(i).type);
/** Waits out the backoff and says how long it was, to 100 ms. */
async function nextSocket(): Promise<number> {
  const count = sockets.length;
  let waited = 0;
  while (sockets.length === count && waited < 120_000) {
    await wait(100);
    waited += 100;
  }
  return waited;
}

const A = 'branch:0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c01';
const B = 'branch:0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c02';

it('sends the token as the first message, never in the URL', async () => {
  const { client, statuses, onResync } = await connected();
  open();
  const access = await client.session.accessToken();
  expect(last().url).toBe('wss://club.example/ws/v1/manager');
  expect(last().message(0)).toEqual({ type: 'authenticate', accessToken: access });
  expect(types()).toEqual(['authenticate', 'subscribe']);
  expect(statuses).toEqual(['connecting', 'open']);
  expect(onResync).toHaveBeenCalledTimes(1);
});

it('passes on known events and ignores everything else', async () => {
  const { events } = await connected();
  open();
  last().receive('not json');
  last().receive('null');
  last().receive(envelope('something.new', {}));
  last().receive(envelope('connection.heartbeat', { expiresInSeconds: 1 }));
  last().receive(envelope('connection.error', { code: 'unavailable' }));
  last().receive(envelope('session.updated', { sessionId: 'x' }));
  expect(events).toEqual(['session.updated']);
});

it('reconnects with a growing, capped delay and asks for a refetch each time', async () => {
  const { onResync, statuses } = await connected();
  open();
  for (const delay of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
    const before = sockets.length;
    drop();
    expect(statuses.at(-1)).toBe('offline');
    await wait(delay - 1);
    expect(sockets).toHaveLength(before);
    await wait(1);
    expect(sockets).toHaveLength(before + 1);
  }
  open();
  expect(onResync).toHaveBeenCalledTimes(2);
  // Stayed open: the backoff starts over.
  await wait(10_000);
  drop();
  await wait(1000);
  expect(sockets).toHaveLength(9);
});

it('spreads the delay with jitter', async () => {
  await connected(() => 0);
  drop();
  await wait(500);
  expect(sockets).toHaveLength(2);
});

it('refreshes once in a run of failures, not on every attempt', async () => {
  await connected();
  for (let i = 0; i < 5; i += 1) {
    last().onopen?.({});
    drop(4401);
    await nextSocket();
  }
  expect(server.calls('/auth/refresh')).toHaveLength(1);
});

it('sends the new token after a 4401', async () => {
  await connected();
  last().onopen?.({});
  const refused = last().message(0).accessToken;
  drop(4401);
  await nextSocket();
  last().onopen?.({});
  expect(last().message(0).accessToken).not.toBe(refused);
});

it.each([1001, 1006, 1013, 4400, 4408])('does not refresh after close code %i', async (code) => {
  await connected();
  await wait(61_000);
  for (let i = 0; i < 3; i += 1) {
    await nextSocket();
    last().onopen?.({});
    drop(code);
  }
  expect(server.calls('/auth/refresh')).toHaveLength(0);
});

it.each([4403, 4429])('waits the longest delay after close code %i', async (code) => {
  await connected();
  open();
  drop(code);
  await wait(29_999);
  expect(sockets).toHaveLength(1);
  await wait(1);
  expect(sockets).toHaveLength(2);
});

it('renews an expired token before connecting', async () => {
  await connected();
  open();
  // As after a sleep: the clock has moved on and no timer has run.
  vi.setSystemTime(Date.now() + 15 * 60_000);
  drop();
  await wait(1000);
  expect(server.calls('/auth/refresh')).toHaveLength(1);
});

it('signs out and stops when the server revokes this session', async () => {
  const { client, realtime } = await connected();
  open();
  last().receive(
    envelope('operator_session.revoked', { sessionId: 'session-1', reason: 'disabled' }),
  );
  await wait(60_000);
  expect(client.session.status).toBe('signed_out');
  expect(realtime.status).toBe('stopped');
  expect(last().closed).toBe(true);
  expect(sockets).toHaveLength(1);
});

it('stops on sign-out, and can skip the wait when the network returns', async () => {
  const { client, realtime } = await connected();
  drop();
  realtime.reconnectNow();
  await wait(0);
  expect(sockets).toHaveLength(2);
  await client.session.signOut();
  await wait(60_000);
  realtime.reconnectNow();
  expect(realtime.status).toBe('stopped');
  expect(sockets).toHaveLength(2);
});

describe('subscriptions', () => {
  it('is open only once the matching subscription.updated arrives', async () => {
    const { realtime, onResync } = await connected();
    last().onopen?.({});
    expect(types()).toEqual(['authenticate']);
    last().authenticated();
    last().subscribed([], '00000000-0000-4000-8000-ffffffffffff');
    expect(realtime.status).toBe('connecting');
    expect(onResync).not.toHaveBeenCalled();
    last().subscribed();
    expect(realtime.status).toBe('open');
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('remembers the topics, resubscribes on a change and resyncs when confirmed', async () => {
    const { realtime, onResync } = await connected();
    realtime.setTopics([A]);
    open();
    expect(last().message(-1).topics).toEqual([A]);
    await wait(600);
    realtime.setTopics([A, B, A]);
    const older = last().message(-1).requestId;
    expect(last().message(-1).topics).toEqual([A, B]);
    await wait(600);
    realtime.setTopics([B]);
    expect(last().message(-1).requestId).not.toBe(older);
    last().subscribed([], older);
    expect(onResync).toHaveBeenCalledTimes(1);
    last().subscribed();
    expect(onResync).toHaveBeenCalledTimes(2);
    expect(realtime.status).toBe('open');
    const sent = last().sent.length;
    realtime.setTopics([B]);
    expect(last().sent).toHaveLength(sent);
    drop();
    await nextSocket();
    open();
    expect(last().message(1)).toMatchObject({ type: 'subscribe', topics: [B] });
  });

  it('reports refused topics, also when access is taken away later', async () => {
    const { realtime, onRefused, onResync, events } = await connected();
    realtime.setTopics([A, B]);
    last().onopen?.({});
    last().authenticated();
    last().subscribed([B]);
    expect(onRefused).toHaveBeenLastCalledWith([{ topic: B, code: 'topic_unavailable' }]);
    expect(realtime.status).toBe('open');
    last().receive(
      envelope('subscription.updated', {
        topics: [],
        refused: [{ topic: A, code: 'topic_unavailable' }],
      }),
    );
    expect(onRefused).toHaveBeenLastCalledWith([{ topic: A, code: 'topic_unavailable' }]);
    expect(onRefused).toHaveBeenCalledTimes(2);
    expect(onResync).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
  });

  it('sends quick changes as one, within what the server allows', async () => {
    const { realtime, onResync } = await connected();
    open();
    for (let i = 0; i < 90; i += 1) {
      realtime.setTopics([`t${i}`]);
      await wait(100);
    }
    await wait(600);
    // 9.6 s: at most one every 600 ms, under the 2 a second that the server refills.
    expect(types().filter((type) => type === 'subscribe').length).toBeLessThanOrEqual(17);
    expect(last().message(-1).topics).toEqual(['t89']);
    expect(onResync).toHaveBeenCalledTimes(1);
    last().subscribed();
    expect(onResync).toHaveBeenCalledTimes(2);
  });

  it('ignores the answer to a set that a waiting change has replaced', async () => {
    const { realtime, onResync } = await connected();
    last().onopen?.({});
    last().authenticated();
    const first = last().message(-1).requestId;
    realtime.setTopics([A]);
    last().subscribed([], first);
    expect(realtime.status).toBe('connecting');
    expect(onResync).not.toHaveBeenCalled();
    await wait(600);
    expect(last().message(-1).topics).toEqual([A]);
    last().subscribed();
    expect(realtime.status).toBe('open');
  });

  it('asks again for the same topics some seconds after a refusal, not at once', async () => {
    const { realtime, onRefused, onResync } = await connected();
    onRefused.mockImplementation(() => realtime.setTopics([A]));
    realtime.setTopics([A]);
    last().onopen?.({});
    last().authenticated();
    last().subscribed([A]);
    last().accepted = true;
    expect(realtime.status).toBe('open');
    await wait(9999);
    realtime.setTopics([A]);
    expect(types().filter((type) => type === 'subscribe')).toHaveLength(1);
    await wait(1);
    realtime.setTopics([A]);
    realtime.setTopics([A]);
    expect(types().filter((type) => type === 'subscribe')).toHaveLength(2);
    last().subscribed();
    expect(onResync).toHaveBeenCalledTimes(2);
  });

  it('waits for the set that onRefused asked for', async () => {
    const { realtime, onRefused, onResync } = await connected();
    onRefused.mockImplementation(() => realtime.setTopics([A]));
    realtime.setTopics([A, B]);
    last().onopen?.({});
    last().authenticated();
    last().subscribed([B]);
    expect(onResync).not.toHaveBeenCalled();
    await wait(600);
    expect(last().message(-1).topics).toEqual([A]);
    last().subscribed();
    expect(realtime.status).toBe('open');
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('takes no more topics than the server does', async () => {
    const { realtime } = await connected();
    expect(() => realtime.setTopics(Array.from({ length: 51 }, (_, i) => `t${i}`))).toThrow(
      RangeError,
    );
  });
});

describe('keeping the connection alive', () => {
  it('authenticates again before the token expires, by the duration the server gave', async () => {
    const { client, realtime, onResync } = await connected();
    open();
    const first = last().message(0).accessToken;
    // The first 14 minutes pass with the same token.
    await wait(840_000 - 1);
    expect(types().filter((type) => type === 'authenticate')).toHaveLength(1);
    await wait(1);
    const renewals = last()
      .sent.map((_, i) => last().message(i))
      .filter((message) => message.type === 'authenticate');
    expect(renewals).toHaveLength(2);
    expect(renewals[1]?.accessToken).toBe(await client.session.accessToken());
    expect(renewals[1]?.accessToken).not.toBe(first);
    expect(types().filter((type) => type === 'subscribe')).toHaveLength(1);
    expect(onResync).toHaveBeenCalledTimes(1);
    expect(realtime.status).toBe('open');
    expect(sockets).toHaveLength(1);
  });

  it('renews a short-lived token although this clock says it is still good', async () => {
    await connected();
    last().expiresInSeconds = 100;
    open();
    await wait(50_000);
    expect(server.calls('/auth/refresh')).toHaveLength(1);
    expect(sockets).toHaveLength(1);
  });

  it('keeps the socket and tries again when the renewal cannot be answered', async () => {
    await connected();
    last().expiresInSeconds = 100;
    open();
    server.fail('/auth/refresh', 'offline', 2);
    await wait(61_000);
    expect(types().filter((type) => type === 'authenticate')).toHaveLength(2);
    expect(sockets).toHaveLength(1);
  });

  it('sends heartbeats at the interval the server asked for', async () => {
    await connected();
    open();
    await wait(24_999);
    expect(types()).not.toContain('heartbeat');
    await wait(50_001);
    expect(types().filter((type) => type === 'heartbeat')).toHaveLength(3);
    expect(sockets).toHaveLength(1);
  });

  it('reconnects when a heartbeat gets no answer', async () => {
    const { statuses } = await connected();
    open();
    last().silent = true;
    await wait(34_999);
    expect(statuses.at(-1)).toBe('open');
    await wait(1);
    expect(statuses.at(-1)).toBe('offline');
  });

  it.each(['authenticate', 'subscribe'])('reconnects when %s cannot be sent', async (type) => {
    const { statuses } = await connected();
    const socket = last();
    const send = socket.send.bind(socket);
    socket.send = (data) => {
      if (data.includes(`"type":"${type}"`)) throw new Error('not open');
      send(data);
    };
    socket.onopen?.({});
    if (type === 'subscribe') socket.authenticated();
    expect(statuses.at(-1)).toBe('offline');
    expect(socket.closed).toBe(true);
    await wait(1000);
    open();
    expect(statuses.at(-1)).toBe('open');
    // Nothing left over from the failed socket.
    await wait(60_000);
    expect(sockets).toHaveLength(2);
  });

  it.each(['before', 'after'])(
    'refreshes again for a second 4401 soon after, %s the topics are confirmed',
    async (when) => {
      await connected();
      const used: unknown[] = [];
      for (let i = 0; i < 2; i += 1) {
        last().onopen?.({});
        used.push(last().message(0).accessToken);
        last().authenticated();
        if (when === 'after') last().subscribed();
        drop(4401);
        await nextSocket();
      }
      last().onopen?.({});
      used.push(last().message(0).accessToken);
      expect(new Set(used).size).toBe(3);
      expect(server.calls('/auth/refresh')).toHaveLength(2);
    },
  );

  it.each(['never opens', 'does not authenticate', 'does not confirm the topics'])(
    'reconnects when the server %s',
    async (how) => {
      const { statuses } = await connected();
      if (how !== 'never opens') last().onopen?.({});
      if (how === 'does not confirm the topics') last().authenticated();
      await wait(9999);
      expect(statuses.at(-1)).toBe('connecting');
      await wait(1);
      expect(statuses.at(-1)).toBe('offline');
    },
  );
});
