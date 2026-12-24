// P1-21 / P1-23: an outage that outlasts the access token must not sign the operator out, and the
// client must keep trying until a refresh is answered.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApiClient } from './client.js';
import { createRealtime } from './realtime.js';
import { browser, FakeServer, FakeSocket } from './test/fake.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('stays signed in while the refresh cannot be answered, and connects once it can', async () => {
  const server = new FakeServer();
  const sockets: FakeSocket[] = [];
  let offline = false;
  let lost = 0;
  const client = createApiClient({
    baseUrl: '/api/v1',
    auth: { platform: 'web', lock: browser().lock },
    fetch: (url, init) => {
      if (!offline) return server.fetch(url, init);
      lost += 1;
      return Promise.reject(new TypeError('fetch failed'));
    },
  });
  await client.session.signIn({ username: 'ana', password: 'correct horse battery' });
  const realtime = createRealtime({
    session: client.session,
    url: 'wss://club.example/ws/v1/manager',
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    onEvent: () => undefined,
    onResync: () => undefined,
    random: () => 1,
  });
  realtime.start();
  await vi.advanceTimersByTimeAsync(0);
  sockets[0]?.accept();

  // As after a sleep: the token has expired and no timer has run. The server cannot be reached.
  offline = true;
  vi.setSystemTime(Date.now() + 16 * 60_000);
  sockets[0]?.onclose?.({ code: 1006 });
  await vi.advanceTimersByTimeAsync(120_000);

  expect(lost).toBeGreaterThan(1);
  expect(client.session.status).toBe('signed_in');
  expect(realtime.status).not.toBe('stopped');
  // No socket was opened with the expired token.
  expect(sockets).toHaveLength(1);

  offline = false;
  for (let waited = 0; sockets.length < 2 && waited < 60_000; waited += 100) {
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(sockets).toHaveLength(2);
  sockets[1]?.accept();
  expect(realtime.status).toBe('open');
  realtime.stop();
});
