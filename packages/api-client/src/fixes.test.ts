// One test or more for each finding of the P1-23 code review and security audit.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient, type ApiClient } from './client.js';
import { NetworkError, SignedOutError, SignOutUnconfirmedError } from './errors.js';
import { createRealtime, type RealtimeOptions, type RealtimeStatus } from './realtime.js';
import type { SessionEvent } from './session.js';
import { browser, FakeServer, FakeSocket, MemoryStore } from './test/fake.js';

const credentials = { username: 'ana', password: 'correct horse battery' };
const branch = { name: 'North', code: 'N' };

let server: FakeServer;
beforeEach(() => {
  vi.useFakeTimers();
  server = new FakeServer();
});
afterEach(() => vi.useRealTimers());

async function settle<T>(promise: Promise<T>, ms = 30_000): Promise<T> {
  const settled = promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await vi.advanceTimersByTimeAsync(ms);
  const result = await settled;
  if (!result.ok) throw result.error;
  return result.value;
}

function watch(client: ApiClient): SessionEvent[] {
  const events: SessionEvent[] = [];
  client.session.subscribe((event) => events.push(event));
  return events;
}

function web(tab = browser()) {
  const client = createApiClient({
    baseUrl: '/api/v1',
    auth: { platform: 'web', lock: tab.lock, channel: tab.channel() },
    fetch: server.fetch,
  });
  return { client, events: watch(client), tab };
}

function mobile(store = new MemoryStore()) {
  const client = createApiClient({
    baseUrl: 'https://club.example/api/v1',
    auth: { platform: 'mobile', tokenStore: store },
    fetch: server.fetch,
  });
  return { client, store, events: watch(client) };
}

async function signedIn<T extends { client: ApiClient }>(made: T): Promise<T> {
  await made.client.session.signIn(credentials);
  return made;
}

const me = (client: ApiClient) => client.request('get', '/auth/me');

function live(client: ApiClient, sockets: FakeSocket[], extra: Partial<RealtimeOptions> = {}) {
  return createRealtime({
    session: client.session,
    url: 'wss://club.example/ws/v1/manager',
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    onEvent: () => {},
    onResync: () => {},
    random: () => 1,
    ...extra,
  });
}

describe('A: realtime can be restarted from a session listener', () => {
  it.each(['before', 'after'])('a listener added %s the first start', async (order) => {
    const { client } = await signedIn(web());
    const sockets: FakeSocket[] = [];
    const realtime = live(client, sockets);
    const restart = () =>
      client.session.subscribe((event) => {
        if (event.type === 'replaced') realtime.start();
      });
    if (order === 'before') restart();
    realtime.start();
    if (order === 'after') restart();
    await vi.advanceTimersByTimeAsync(0);
    await settle(client.session.signIn(credentials), 0);
    expect(sockets).toHaveLength(2);
    expect(sockets[0]?.closed).toBe(true);
    expect(sockets[1]?.closed).toBe(false);
    sockets[1]?.accept();
    expect(sockets[1]?.message(0)).toEqual({
      type: 'authenticate',
      accessToken: await client.session.accessToken(),
    });
    expect(realtime.status).toBe('open');
  });

  it('a listener that stops and starts does not loop', async () => {
    const { client } = await signedIn(web());
    const sockets: FakeSocket[] = [];
    const realtime = live(client, sockets);
    client.session.subscribe((event) => {
      if (event.type !== 'replaced') return;
      realtime.stop();
      realtime.start();
    });
    realtime.start();
    await vi.advanceTimersByTimeAsync(0);
    await settle(client.session.signIn(credentials), 0);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.closed).toBe(false);
  });
});

describe('B: sign-out says when it cannot be confirmed', () => {
  const refusedLogout = { status: 401, code: 'unauthenticated' };

  it('web: a 401 from logout takes the cookie, so it is not a clean sign-out', async () => {
    const { client, events } = await signedIn(web());
    server.fail('/auth/logout', refusedLogout);
    await expect(settle(client.session.signOut())).rejects.toBeInstanceOf(SignOutUnconfirmedError);
    expect(server.cookie).toBeUndefined();
    expect(server.families[0]?.revoked).toBe(false);
    expect(client.session.status).toBe('signed_out');
    expect(events.at(-1)).toEqual({ type: 'signed_out', reason: 'refused' });
  });

  /** A sign-out whose logout answers 401; `then` arranges what the client meets next. */
  async function refusedThen(client: ApiClient, then: () => void) {
    server.fail('/auth/logout', refusedLogout);
    const out = client.session.signOut();
    const result = out.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    then();
    await vi.advanceTimersByTimeAsync(30_000);
    return result;
  }

  it('web: the same when the refresh after it cannot be answered', async () => {
    const { client } = await signedIn(web());
    const result = await refusedThen(client, () => {
      server.onSeen = (path) => {
        if (path === '/auth/logout') server.fail('/auth/refresh', 'offline', 2);
      };
    });
    expect(result).toBeInstanceOf(SignOutUnconfirmedError);
    expect(client.session.status).toBe('signed_out');
  });

  it('mobile: a refresh refused after the 401 is not clean either', async () => {
    const { client, store } = await signedIn(mobile());
    const result = await refusedThen(client, () => {
      server.onSeen = (path) => {
        if (path === '/auth/logout') server.revokeAll();
      };
    });
    expect(result).toBeInstanceOf(SignOutUnconfirmedError);
    expect(store.value).toBeUndefined();
  });

  it('is quiet when the refresh before any logout is refused', async () => {
    const { client } = await signedIn(web());
    server.revokeAll();
    await expect(settle(client.session.signOut())).resolves.toBeUndefined();
    expect(server.calls('/auth/logout')).toHaveLength(0);
  });
});

describe('C: sign-out ends only the session it was asked for', () => {
  it('does nothing to a sign-in that was queued before it', async () => {
    const { client } = await signedIn(web());
    const next = client.session.signIn(credentials);
    const out = expect(settle(client.session.signOut())).rejects.toBeInstanceOf(SignedOutError);
    await settle(next);
    await out;
    expect(server.calls('/auth/logout')).toHaveLength(0);
    expect(client.session.status).toBe('signed_in');
    expect(server.families[1]?.revoked).toBe(false);
  });

  it('does not log out whoever the shared cookie now belongs to', async () => {
    const { client, events } = await signedIn(web());
    await signedIn(
      // Its own lock and channel: this tab hears nothing about it.
      web(),
    );
    await expect(settle(client.session.signOut())).rejects.toBeInstanceOf(SignedOutError);
    expect(server.calls('/auth/logout')).toHaveLength(0);
    expect(events.at(-1)).toEqual({ type: 'replaced' });
    expect(server.families[1]?.revoked).toBe(false);
  });
});

describe('D: tokens go only where they are protected', () => {
  const store = new MemoryStore();
  const make = (baseUrl: string, platform: 'web' | 'mobile', allowInsecure?: boolean) => () =>
    createApiClient({
      baseUrl,
      auth:
        platform === 'web' ? { platform, lock: browser().lock } : { platform, tokenStore: store },
      ...(allowInsecure === undefined ? {} : { allowInsecure }),
    });

  it.each([
    'http://club.example/api/v1',
    '/api/v1',
    'club.example/api/v1',
    'https://user:pw@club.example/api/v1',
    'https://localhost@evil.example/api/v1',
    'https://club.example/api/v1?x=1',
    'https://club.example/api/v1#x',
    'https://club.example\\@evil.example',
    'ftp://localhost/api/v1',
  ])('mobile refuses %s', (url) => {
    expect(make(url, 'mobile')).toThrow();
  });

  it.each([
    'https://club.example/api/v1',
    'https://192.168.1.10:8443/api/v1',
    'http://localhost:3000/api/v1',
    'http://127.0.0.1/api/v1',
    'http://[::1]:3000/api/v1',
  ])('mobile takes %s', (url) => {
    expect(make(url, 'mobile')).not.toThrow();
  });

  it('mobile takes http elsewhere only when asked to', () => {
    expect(make('http://10.0.2.2:3000/api/v1', 'mobile', true)).not.toThrow();
    expect(make('ftp://10.0.2.2/api/v1', 'mobile', true)).toThrow();
  });

  it.each(['https://club.example/api/v1', '//evil.example/api', 'api/v1', '/\\evil', '/a?b'])(
    'web refuses %s',
    (url) => {
      expect(make(url, 'web', true)).toThrow();
    },
  );

  it.each([
    'ws://club.example/ws/v1/manager',
    'wss://u:p@club.example/ws/v1/manager',
    'wss://club.example/ws/v1/manager?token=x',
    'wss://club.example/ws/v1/manager#x',
    '/ws/v1/manager',
  ])('realtime refuses %s', (url) => {
    const { client } = web();
    expect(() => live(client, [], { url })).toThrow();
  });

  it('realtime takes ws for localhost or when asked to', () => {
    const { client } = web();
    expect(() => live(client, [], { url: 'ws://localhost:3000/ws' })).not.toThrow();
    expect(() => live(client, [], { url: 'ws://10.0.2.2/ws', allowInsecure: true })).not.toThrow();
  });
});

describe('E: paths and query names cannot change the route', () => {
  it.each(['', '.', '..', undefined])('sends nothing for the path parameter %j', async (value) => {
    const { client } = await signedIn(web());
    const path = (value === undefined ? {} : { operatorId: value }) as { operatorId: string };
    await expect(client.request('get', '/operators/{operatorId}', { path })).rejects.toThrow(
      TypeError,
    );
    expect(server.seen).toHaveLength(1);
  });

  it('encodes query names', async () => {
    const { client } = await signedIn(web());
    await client.request('get', '/branches', { query: { 'a&b=c': 'd' } as object });
    expect(server.seen.at(-1)?.path).toBe('/branches?a%26b%3Dc=d');
  });
});

describe('F: fetch options', () => {
  it('refuses redirects everywhere, and sends cache only on web', async () => {
    const browserTab = await signedIn(web());
    await me(browserTab.client);
    const fromWeb = server.seen.length;
    const app = await signedIn(mobile());
    await me(app.client);
    for (const [i, call] of server.seen.entries()) {
      expect(call.init.redirect).toBe('error');
      expect(call.init.cache).toBe(i < fromWeb ? 'no-store' : undefined);
      expect('cache' in call.init).toBe(i < fromWeb);
    }
  });
});

describe('G: a refresh is not replayed after the grace window', () => {
  const platforms = [
    ['web', () => web()],
    ['mobile', () => mobile()],
  ] as const;

  async function expiring(make: () => { client: ApiClient }) {
    const { client } = await signedIn(make());
    server.expireAccessTokens();
    const path = server.seen[0]?.path.replace('login', 'refresh') ?? '';
    return { client, path };
  }

  it.each(platforms)('%s waits for a refresh that answers after 6 s', async (_, make) => {
    const { client, path } = await expiring(make);
    const release = server.hold(path);
    const done = me(client);
    await vi.advanceTimersByTimeAsync(6000);
    release();
    await expect(done).resolves.toBeDefined();
    expect(server.calls(path)).toHaveLength(1);
    expect(client.session.status).toBe('signed_in');
  });

  it.each(platforms)('%s does not repeat one that hangs past the timeout', async (_, make) => {
    const { client, path } = await expiring(make);
    server.fail(path, 'hang');
    const failure = me(client).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await failure).toEqual(new NetworkError('timeout'));
    expect(server.calls(path)).toHaveLength(1);
    expect(client.session.status).toBe('signed_in');
  });

  it('does not repeat one that failed late, as after the app slept', async () => {
    const { client } = await signedIn(mobile());
    server.expireAccessTokens();
    server.fail('/auth/mobile/refresh', 'hang');
    const failure = me(client).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await failure).toEqual(new NetworkError('timeout'));
    expect(server.calls('/auth/mobile/refresh')).toHaveLength(1);
  });
});

describe('H: waits of a request are bounded and can be cancelled', () => {
  const busy = { status: 503 };

  it('does not wait for a long Retry-After', async () => {
    const { client } = await signedIn(web());
    server.fail('/auth/me', { ...busy, retryAfter: 3600 });
    await expect(settle(me(client), 0)).rejects.toMatchObject({ retryAfterSeconds: 3600 });
    expect(server.calls('/auth/me')).toHaveLength(1);
  });

  it.each([
    ['a busy server', { ...busy, retryAfter: 20 }],
    ['a lost answer', 'offline' as const],
  ])('abort ends the wait after %s', async (_, fault) => {
    const { client } = await signedIn(web());
    server.fail('/auth/me', fault);
    let abort = () => {};
    const signal = {
      aborted: false,
      addEventListener: (_type: 'abort', listener: () => void) => {
        abort = () => {
          signal.aborted = true;
          listener();
        };
      },
      removeEventListener: () => {},
    };
    const done = expect(client.request('get', '/auth/me', { signal })).rejects.toThrow(
      new NetworkError('aborted'),
    );
    await vi.advanceTimersByTimeAsync(10);
    abort();
    await done;
    expect(server.calls('/auth/me')).toHaveLength(1);
  });
});

describe('I: calls of a new session do not join the old one’s refresh', () => {
  it('refreshes again after another tab signed in', async () => {
    const { client, tab } = await signedIn(web());
    const other = tab.channel();
    server.expireAccessTokens();
    const release = server.hold('/auth/refresh');
    const old = me(client).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    other.post({ type: 'signed_in' });
    await vi.advanceTimersByTimeAsync(0);
    const fresh = me(client);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(await old).toBeInstanceOf(SignedOutError);
    await expect(settle(fresh)).resolves.toBeDefined();
  });
});

describe('J: mobile sign-out with a store that will not save', () => {
  it('still ends the server session', async () => {
    const { client, store } = await signedIn(mobile());
    store.failWrites = 10;
    await settle(client.session.signOut());
    expect(server.calls('/auth/logout')).toHaveLength(1);
    expect(server.families[0]?.revoked).toBe(true);
    expect(store.value).toBeUndefined();
    expect(client.session.status).toBe('signed_out');
  });
});

describe('K: callbacks that throw', () => {
  const broken = () => {
    throw new Error('broken screen');
  };

  it('do not stop reconnection', async () => {
    const { client } = await signedIn(web());
    const sockets: FakeSocket[] = [];
    const realtime = live(client, sockets, {
      onStatus: broken,
      onResync: broken,
      onEvent: broken,
      onRefused: broken,
    });
    realtime.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.accept();
    sockets[0]?.receive({ id: '0', type: 'session.updated', v: 1, data: {} });
    sockets[0]?.onclose?.({});
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(2);
  });

  it('a connect that fails is retried', async () => {
    const { client } = await signedIn(web());
    let attempts = 0;
    const realtime = live(client, [], {
      createSocket: () => {
        attempts += 1;
        return broken();
      },
    });
    realtime.start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(attempts).toBe(3);
  });

  it('a stop from onStatus stays stopped', async () => {
    const { client } = await signedIn(web());
    const sockets: FakeSocket[] = [];
    const seen: RealtimeStatus[] = [];
    const realtime = live(client, sockets, {
      onStatus: (status) => {
        seen.push(status);
        if (status === 'offline') realtime.stop();
      },
    });
    realtime.start();
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.onclose?.({});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect(seen.at(-1)).toBe('stopped');
  });
});

describe('L: an app can tell that an answer belongs to an earlier session', () => {
  it('the epoch changes while a command is being answered', async () => {
    const { client } = await signedIn(web());
    const release = server.hold('/branches');
    const before = client.session.epoch;
    const command = client.request('post', '/branches', {
      body: branch,
      idempotencyKey: client.newIdempotencyKey(),
    });
    await settle(client.session.signIn(credentials), 0);
    release();
    await command;
    expect(client.session.epoch).not.toBe(before);
  });
});
