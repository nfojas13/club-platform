import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient, type ApiClient } from './client.js';
import { ApiError, NetworkError, SignedOutError, StorageError } from './errors.js';
import type { SessionEvent } from './session.js';
import { browser, FakeServer, MemoryStore } from './test/fake.js';

const credentials = { username: 'ana', password: 'correct horse battery' };
const branch = { name: 'North', code: 'N' };

let server: FakeServer;
beforeEach(() => {
  vi.useFakeTimers();
  server = new FakeServer();
});
afterEach(() => vi.useRealTimers());

/** Runs every waiting timer while the promise settles. */
async function settle<T>(promise: Promise<T>, ms = 5000): Promise<T> {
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
  return { client, events: watch(client) };
}

async function signedInWeb(tab = browser()) {
  const made = web(tab);
  await made.client.session.signIn(credentials);
  return made;
}

function mobile(store = new MemoryStore()) {
  const client = createApiClient({
    baseUrl: 'https://club.example/api/v1',
    auth: { platform: 'mobile', tokenStore: store },
    fetch: server.fetch,
  });
  return { client, store, events: watch(client) };
}

async function signedInMobile() {
  const made = mobile();
  await made.client.session.signIn(credentials);
  return made;
}

const me = (client: ApiClient) => client.request('get', '/auth/me');

describe('refresh', () => {
  it('runs once for simultaneous 401 answers', async () => {
    const { client } = await signedInWeb();
    server.expireAccessTokens();
    await settle(Promise.all([me(client), me(client), me(client), me(client)]));
    expect(server.calls('/auth/refresh')).toHaveLength(1);
    expect(server.calls('/auth/refresh')[0]?.headers['X-Requested-With']).toBe('club-web');
  });

  it('is not repeated for a 401 that arrives after it finished', async () => {
    const { client } = await signedInWeb();
    const stale = await client.session.accessToken();
    server.expireAccessTokens();
    await settle(me(client));
    const fresh = await client.session.refreshAfter(stale);
    expect(fresh).not.toBe(stale);
    expect(server.calls('/auth/refresh')).toHaveLength(1);
  });

  it('saves the rotated mobile token before the new session is used', async () => {
    const { client, store } = await signedInMobile();
    const first = store.value;
    server.expireAccessTokens();
    const inner = store.write;
    let requestsAtWrite = 0;
    store.write = (value) => {
      requestsAtWrite = server.calls('/auth/me').length;
      return inner(value);
    };
    await settle(me(client));
    expect(requestsAtWrite).toBe(1);
    expect(server.calls('/auth/me')).toHaveLength(2);
    expect(store.value).not.toBe(first);
  });

  it('keeps a mobile token the store refused and uses it next time', async () => {
    const { client, store, events } = await signedInMobile();
    server.expireAccessTokens();
    server.grace = false;
    store.failWrites = 1;
    const failure = await settle(me(client)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StorageError);
    expect(String(failure)).not.toContain('refresh-');
    await settle(me(client));
    expect(store.value).toBe(server.families[0]?.current);
    expect(events.map((e) => e.type)).toEqual(['signed_in']);
  });

  it.each([
    ['the network is down', 'offline', 2],
    ['the server fails', { status: 500 }, 2],
    ['it stays rate limited', { status: 429, code: 'rate_limited', retryAfter: 2 }, 3],
    ['the origin is refused', { status: 403, code: 'csrf_check_failed' }, 1],
    ['something in between answers 401', { status: 401 }, 1],
  ] as const)('is not a sign-out when %s', async (_, fault, calls) => {
    const { client, events } = await signedInWeb();
    server.expireAccessTokens();
    server.fail('/auth/refresh', fault, calls);
    await expect(settle(me(client))).rejects.toThrow();
    expect(server.calls('/auth/refresh')).toHaveLength(calls);
    expect(client.session.status).toBe('signed_in');
    expect(events.map((e) => e.type)).toEqual(['signed_in']);
    await settle(me(client));
  });

  it('waits as long as Retry-After says', async () => {
    const { client } = await signedInWeb();
    server.expireAccessTokens();
    server.fail('/auth/refresh', { status: 429, code: 'rate_limited', retryAfter: 4 });
    const done = me(client);
    await vi.advanceTimersByTimeAsync(3999);
    expect(server.calls('/auth/refresh')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(server.calls('/auth/refresh')).toHaveLength(2);
  });

  it('repeats a lost answer once, soon enough for the grace window', async () => {
    const { client, store } = await signedInMobile();
    server.expireAccessTokens();
    server.fail('/auth/mobile/refresh', 'lost');
    await settle(me(client), 600);
    const sent = server.calls('/auth/mobile/refresh').map((c) => c.body);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual(sent[1]);
    expect(store.value).toBe(server.families[0]?.current);
  });

  it('signs out once when refused', async () => {
    const { client, store, events } = await signedInMobile();
    server.revokeAll();
    const results = await settle(Promise.allSettled([me(client), me(client), me(client)]));
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    await expect(me(client)).rejects.toBeInstanceOf(SignedOutError);
    expect(server.calls('/auth/mobile/refresh')).toHaveLength(1);
    expect(events).toEqual([{ type: 'signed_in' }, { type: 'signed_out', reason: 'refused' }]);
    expect(store.value).toBeUndefined();
  });

  it('gives up on a request that hangs', async () => {
    const { client } = await signedInWeb();
    server.expireAccessTokens();
    server.fail('/auth/refresh', 'hang', 2);
    await expect(settle(me(client), 40_000)).rejects.toThrow(new NetworkError('timeout'));
    expect(client.session.status).toBe('signed_in');
  });
});

describe('restore', () => {
  it('signs a reloaded web app back in from the cookie', async () => {
    await signedInWeb();
    const { client } = web();
    await expect(client.session.restore()).resolves.toBe('signed_in');
  });

  it('signs a restarted mobile app back in from the store', async () => {
    const { store } = await signedInMobile();
    const { client } = mobile(store);
    await expect(client.session.restore()).resolves.toBe('signed_in');
  });

  it('answers signed_out without a session, and throws when it cannot tell', async () => {
    const { client } = mobile();
    await expect(client.session.restore()).resolves.toBe('signed_out');
    const offline = web();
    server.fail('/auth/refresh', 'offline', 2);
    await expect(settle(offline.client.session.restore())).rejects.toBeInstanceOf(NetworkError);
    expect(offline.client.session.status).toBe('unknown');
  });
});

describe('sign-in', () => {
  it('reports a lockout with its wait and is not repeated', async () => {
    const { client } = web();
    server.fail('/auth/login', { status: 429, code: 'rate_limited', retryAfter: 30 });
    const error = await settle(client.session.signIn(credentials)).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 429, retryAfterSeconds: 30 });
    server.fail('/auth/login', 'offline');
    await expect(settle(client.session.signIn(credentials))).rejects.toBeInstanceOf(NetworkError);
    expect(server.calls('/auth/login')).toHaveLength(2);
  });

  it('does not keep a mobile session whose token could not be saved', async () => {
    const { client, store } = mobile();
    store.failWrites = 1;
    await expect(client.session.signIn(credentials)).rejects.toBeInstanceOf(StorageError);
    await expect(client.session.restore()).resolves.toBe('signed_out');
    expect(server.calls('/auth/mobile/refresh')).toHaveLength(0);
  });
});

describe('sign-out', () => {
  it('refreshes before it calls logout, so an expired token ends the server session', async () => {
    const { client, events } = await signedInWeb();
    server.expireAccessTokens();
    await settle(client.session.signOut());
    expect(server.seen.map((c) => c.path)).toEqual([
      '/auth/login',
      '/auth/refresh',
      '/auth/logout',
    ]);
    expect(server.families[0]?.revoked).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'signed_out', reason: 'sign_out' });
  });

  it('does not treat a 401 of logout as signed out', async () => {
    const { client, store } = await signedInMobile();
    server.fail('/auth/logout', { status: 401, code: 'unauthenticated' });
    await settle(client.session.signOut());
    expect(server.calls('/auth/logout')).toHaveLength(2);
    expect(server.families[0]?.revoked).toBe(true);
    expect(store.value).toBeUndefined();
  });

  it('stays signed in when the server cannot be reached', async () => {
    const { client, store } = await signedInMobile();
    server.fail('/auth/logout', 'offline');
    await expect(settle(client.session.signOut())).rejects.toBeInstanceOf(NetworkError);
    expect(client.session.status).toBe('signed_in');
    expect(store.value).toBeDefined();
  });

  it('waits for a refresh in flight and leaves nothing behind it', async () => {
    const { client, store } = await signedInMobile();
    server.expireAccessTokens();
    const request = me(client).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    await settle(client.session.signOut());
    await request;
    expect(client.session.status).toBe('signed_out');
    expect(store.value).toBeUndefined();
    expect(store.log.at(-1)).toBe('clear');
    expect(server.families[0]?.revoked).toBe(true);
  });
});

describe('two tabs', () => {
  it('never refresh at the same time', async () => {
    const tabs = browser();
    const a = await signedInWeb(tabs);
    const b = web(tabs);
    await settle(b.client.session.restore());
    server.grace = false;
    server.expireAccessTokens();
    await settle(Promise.all([me(a.client), me(b.client)]));
    expect(server.families[0]?.revoked).toBe(false);
    expect(a.client.session.status).toBe('signed_in');
    expect(b.client.session.status).toBe('signed_in');
  });

  it('are both signed out by one of them', async () => {
    const tabs = browser();
    const a = await signedInWeb(tabs);
    const b = web(tabs);
    await settle(b.client.session.restore());
    await settle(a.client.session.signOut());
    expect(b.events.at(-1)).toEqual({ type: 'signed_out', reason: 'other_tab' });
    await expect(me(b.client)).rejects.toBeInstanceOf(SignedOutError);
  });

  it('are told when another sign-in takes over', async () => {
    const tabs = browser();
    const a = await signedInWeb(tabs);
    const b = web(tabs);
    await settle(b.client.session.signIn(credentials));
    expect(a.events.at(-1)).toEqual({ type: 'replaced' });
  });

  it('never send a call of one sign-in under the next, even without a channel message', async () => {
    const { client, events } = await signedInWeb();
    const other = web();
    await settle(other.client.session.signIn(credentials));
    server.expireAccessTokens();
    const post = client.request('post', '/branches', {
      body: branch,
      idempotencyKey: client.newIdempotencyKey(),
    });
    await expect(settle(post)).rejects.toBeInstanceOf(SignedOutError);
    expect(server.writes).toBe(0);
    expect(events.at(-1)).toEqual({ type: 'replaced' });
  });
});

describe('a sign-in over a live session, in the same tab', () => {
  it.each([
    ['web', signedInWeb],
    ['mobile', signedInMobile],
  ])('%s: says replaced and drops what the previous operator had open', async (_, make) => {
    const { client, events } = await make();
    // Both leave with the old token and are answered after the takeover.
    const releases = [server.hold('/auth/me'), server.hold('/branches')];
    const read = me(client).catch((error: unknown) => error);
    const command = client.request('post', '/branches', {
      body: branch,
      idempotencyKey: client.newIdempotencyKey(),
    });
    const next = client.session.signIn(credentials);
    await settle(next);
    releases.forEach((release) => release());
    expect(await read).toBeInstanceOf(SignedOutError);
    await expect(command).resolves.toBeDefined();
    expect(events.map((e) => e.type)).toEqual(['signed_in', 'replaced']);
  });
});

describe('revoked over the socket', () => {
  it('ignores an event about another session', async () => {
    const { client } = await signedInWeb();
    await client.session.revoked('session-9');
    expect(client.session.status).toBe('signed_in');
    await client.session.revoked('session-1');
    expect(client.session.status).toBe('signed_out');
  });
});

describe('requests', () => {
  it('repeats a POST with the same idempotency key, after a lost answer and after a 401', async () => {
    const { client } = await signedInWeb();
    server.fail('/branches', 'lost');
    server.fail('/branches', { status: 401, code: 'unauthenticated' });
    server.fail('/branches', { status: 503 });
    const key = client.newIdempotencyKey();
    await settle(client.request('post', '/branches', { body: branch, idempotencyKey: key }));
    const calls = server.calls('/branches');
    expect(calls.map((c) => c.headers['Idempotency-Key'])).toEqual([key, key, key, key]);
    expect(server.writes).toBe(1);
  });

  it('stops after three attempts', async () => {
    const { client } = await signedInWeb();
    server.fail('/auth/me', 'offline', 5);
    await expect(settle(me(client))).rejects.toBeInstanceOf(NetworkError);
    expect(server.calls('/auth/me')).toHaveLength(3);
  });

  it('waits out a key that is still being worked on', async () => {
    const { client } = await signedInWeb();
    server.fail('/branches', {
      status: 409,
      code: 'idempotency_request_in_progress',
      retryAfter: 1,
    });
    const idempotencyKey = client.newIdempotencyKey();
    await settle(client.request('post', '/branches', { body: branch, idempotencyKey }));
    expect(server.calls('/branches')).toHaveLength(2);
  });

  it.each([
    ['offline', 'offline' as const],
    ['503', { status: 503 }],
  ])('does not repeat a PATCH when %s', async (_, fault) => {
    const { client } = await signedInWeb();
    server.fail('/organization', fault);
    const patch = client.request('patch', '/organization', { body: { name: 'C', version: 1 } });
    await expect(settle(patch)).rejects.toThrow();
    expect(server.calls('/organization')).toHaveLength(1);
  });

  it('does not loop when a fresh token is refused too', async () => {
    const { client } = await signedInWeb();
    server.fail('/auth/me', { status: 401, code: 'unauthenticated' }, 2);
    await expect(settle(me(client))).rejects.toBeInstanceOf(ApiError);
    expect(server.calls('/auth/me')).toHaveLength(2);
    expect(client.session.status).toBe('signed_in');
  });

  it('builds paths and queries, and sends no token for health', async () => {
    const { client } = await signedInWeb();
    await client.request('get', '/operators/{operatorId}', { path: { operatorId: 'a/b' } });
    await client.request('get', '/branches', { query: { limit: 10, status: 'active' } });
    await client.request('get', '/health/ready');
    expect(server.seen.slice(1).map((c) => c.path)).toEqual([
      '/operators/a%2Fb',
      '/branches?limit=10&status=active',
      '/health/ready',
    ]);
    expect(server.seen.at(-1)?.headers.Authorization).toBeUndefined();
  });

  it('can be cancelled', async () => {
    const { client } = await signedInWeb();
    server.fail('/auth/me', 'hang');
    let abort = () => {};
    const signal = {
      aborted: false,
      addEventListener: (_: 'abort', listener: () => void) => {
        abort = listener;
      },
      removeEventListener: () => {},
    };
    const request = client.request('get', '/auth/me', { signal });
    await vi.advanceTimersByTimeAsync(0);
    abort();
    await expect(request).rejects.toThrow(new NetworkError('aborted'));
    expect(server.calls('/auth/me')).toHaveLength(1);
  });

  it('keeps tokens out of errors, URLs and a printed client', async () => {
    const { client } = await signedInMobile();
    const access = await client.session.accessToken();
    server.fail('/auth/me', { status: 403, code: 'forbidden' });
    const error = await me(client).catch((e: unknown) => e);
    const printed = JSON.stringify([error, client, client.session]) + String(error);
    expect(printed).not.toContain(access);
    expect(printed).not.toContain('refresh-');
    expect(server.seen.every((c) => !c.path.includes(access))).toBe(true);
  });

  it('makes lower-case idempotency keys with the app’s generator', () => {
    const client = createApiClient({
      baseUrl: 'https://club.example/api/v1',
      auth: { platform: 'mobile', tokenStore: new MemoryStore() },
      randomUUID: () => 'ABCDEF01-0000-4000-8000-000000000000',
    });
    expect(client.newIdempotencyKey()).toBe('abcdef01-0000-4000-8000-000000000000');
  });

  it('changes the password without repeating a lost answer, then renews the token', async () => {
    const { client } = await signedInWeb();
    const body = { currentPassword: 'old', newPassword: 'new' };
    await settle(client.changePassword(body, client.newIdempotencyKey()));
    expect(server.calls('/auth/refresh')).toHaveLength(1);
    server.fail('/auth/change-password', 'lost');
    const again = client.changePassword(body, client.newIdempotencyKey());
    await expect(settle(again)).rejects.toBeInstanceOf(NetworkError);
    expect(server.calls('/auth/change-password')).toHaveLength(2);
  });
});

it('the types require what the contract requires', () => {
  const client = createApiClient({
    baseUrl: 'https://club.example/api/v1',
    auth: { platform: 'mobile', tokenStore: new MemoryStore() },
  });
  // Never run: the compiler checks these.
  const check = async () => {
    const list = await client.request('get', '/branches');
    list.items.map((item) => item.name);
    // @ts-expect-error a command POST needs an idempotency key
    await client.request('post', '/branches', { body: branch });
    // @ts-expect-error the path parameter is required
    await client.request('get', '/branches/{branchId}');
    // @ts-expect-error refresh goes through the session
    await client.request('post', '/auth/refresh');
    // @ts-expect-error no such method on this path
    await client.request('delete', '/branches');
    // @ts-expect-error a GET takes no idempotency key
    await client.request('get', '/branches', { idempotencyKey: 'x' });
  };
  expect(check).toBeTypeOf('function');
});
