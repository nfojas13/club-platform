import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from './client.js';
import { ApiError } from './errors.js';
import { browser, FakeServer, MemoryStore } from './test/fake.js';

// P1-29, ADR 0017 "Public status": `GET /status` is anonymous, so the app can show it on the
// sign-in screen, and no token is ever sent with it.

const credentials = { username: 'ana', password: 'correct horse battery' };

let server: FakeServer;
beforeEach(() => {
  vi.useFakeTimers();
  server = new FakeServer();
});
afterEach(() => vi.useRealTimers());

const web = () => {
  const tab = browser();
  return createApiClient({
    baseUrl: '/api/v1',
    auth: { platform: 'web', lock: tab.lock, channel: tab.channel() },
    fetch: server.fetch,
  });
};
const mobile = () =>
  createApiClient({
    baseUrl: 'https://club.example/api/v1',
    auth: { platform: 'mobile', tokenStore: new MemoryStore() },
    fetch: server.fetch,
  });

const tokenHeaders = () =>
  server
    .calls('/status')
    .flatMap((call) => Object.keys(call.headers))
    .filter((name) => name.toLowerCase() === 'authorization');

describe.each([
  { platform: 'web', make: web },
  { platform: 'mobile', make: mobile },
])("request('get', '/status') on $platform", ({ make }) => {
  it('works signed out: one request, no token, no refresh first', async () => {
    const client = make();
    await expect(client.request('get', '/status')).resolves.toEqual({ status: 'ok' });
    expect(server.seen.map((call) => [call.method, call.path])).toEqual([['GET', '/status']]);
    expect(tokenHeaders()).toEqual([]);
  });

  it('sends no token when signed in', async () => {
    const client = make();
    await client.session.signIn(credentials);
    await expect(client.request('get', '/status')).resolves.toEqual({ status: 'ok' });
    expect(server.calls('/status')).toHaveLength(1);
    expect(tokenHeaders()).toEqual([]);
  });

  it('gives not_ready to the caller after its retries, and leaves the sign-in alone', async () => {
    const client = make();
    await client.session.signIn(credentials);
    server.fail('/status', { status: 503, code: 'not_ready' }, 3);
    const answer = client.request('get', '/status').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5000);
    const error = await answer;
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'not_ready' });
    expect(server.calls('/status')).toHaveLength(3);
    expect(tokenHeaders()).toEqual([]);
    expect(server.seen.filter((call) => call.path.endsWith('/refresh'))).toEqual([]);
    expect(client.session.status).toBe('signed_in');
  });
});
