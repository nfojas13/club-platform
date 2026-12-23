import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApiClient } from './client.js';
import { createRealtime, type RealtimeStatus } from './realtime.js';
import { browser, FakeServer, FakeSocket } from './test/fake.js';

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
  const realtime = createRealtime({
    session: client.session,
    url: 'wss://club.example/ws/v1/manager',
    openingMessages: (accessToken) => [`auth ${accessToken}`, 'subscribe'],
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    onEvent: (event) => events.push(event.type),
    onResync,
    onStatus: (status) => statuses.push(status),
    random,
  });
  realtime.start();
  await vi.advanceTimersByTimeAsync(0);
  return { client, realtime, events, statuses, onResync };
}

const last = () => sockets.at(-1) as FakeSocket;
const open = () => last().onopen?.({});
const drop = () => last().onclose?.({});

const envelope = (type: string, data: object) => ({
  id: '0',
  type,
  v: 1,
  occurredAt: '2026-12-23T00:00:00Z',
  data,
});

it('sends the token as the first message, never in the URL', async () => {
  const { client, statuses, onResync } = await connected();
  open();
  const access = await client.session.accessToken();
  expect(last().url).toBe('wss://club.example/ws/v1/manager');
  expect(last().sent).toEqual([`auth ${access}`, 'subscribe']);
  expect(statuses).toEqual(['connecting', 'open']);
  expect(onResync).toHaveBeenCalledTimes(1);
});

it('passes on known events and ignores everything else', async () => {
  const { events } = await connected();
  open();
  last().receive('not json');
  last().receive('null');
  last().receive(envelope('something.new', {}));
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
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(sockets).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(before + 1);
  }
  open();
  expect(onResync).toHaveBeenCalledTimes(2);
  // Stayed open: the backoff starts over.
  await vi.advanceTimersByTimeAsync(10_000);
  drop();
  await vi.advanceTimersByTimeAsync(1000);
  expect(sockets).toHaveLength(9);
});

it('spreads the delay with jitter', async () => {
  await connected(() => 0);
  drop();
  await vi.advanceTimersByTimeAsync(500);
  expect(sockets).toHaveLength(2);
});

it('refreshes once in a run of failures, not on every attempt', async () => {
  await connected();
  await vi.advanceTimersByTimeAsync(61_000);
  for (let i = 0; i < 5; i += 1) {
    drop();
    await vi.advanceTimersByTimeAsync(30_000);
  }
  expect(server.calls('/auth/refresh')).toHaveLength(1);
});

it('renews an expired token before connecting', async () => {
  await connected();
  open();
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  drop();
  await vi.advanceTimersByTimeAsync(1000);
  expect(server.calls('/auth/refresh')).toHaveLength(1);
});

it('signs out and stops when the server revokes this session', async () => {
  const { client, realtime } = await connected();
  open();
  last().receive(
    envelope('operator_session.revoked', { sessionId: 'session-1', reason: 'disabled' }),
  );
  await vi.advanceTimersByTimeAsync(60_000);
  expect(client.session.status).toBe('signed_out');
  expect(realtime.status).toBe('stopped');
  expect(last().closed).toBe(true);
  expect(sockets).toHaveLength(1);
});

it('stops on sign-out, and can skip the wait when the network returns', async () => {
  const { client, realtime } = await connected();
  drop();
  realtime.reconnectNow();
  await vi.advanceTimersByTimeAsync(0);
  expect(sockets).toHaveLength(2);
  await client.session.signOut();
  await vi.advanceTimersByTimeAsync(60_000);
  realtime.reconnectNow();
  expect(realtime.status).toBe('stopped');
  expect(sockets).toHaveLength(2);
});
