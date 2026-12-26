import type { FetchInit, FetchLike } from '@club/api-client';
import { resources } from '@club/ui-shared';
import { describe, expect, it, vi } from 'vitest';
import { createClient } from '../../platform/client';
import { checkServer, STATE_MESSAGE } from './checkServer';

function setup(status: number, body: string) {
  const fetch = vi.fn<FetchLike>(() =>
    Promise.resolve({ status, headers: { get: () => null }, text: () => Promise.resolve(body) }),
  );
  const client = createClient('https://club.example/api/v1', false, {
    fetch,
    auth: {
      platform: 'mobile',
      tokenStore: {
        read: () => Promise.reject(new Error('the status needs no token')),
        write: () => Promise.resolve(),
        clear: () => Promise.resolve(),
      },
    },
  });
  return { client, fetch };
}

const problem = (code: string) => JSON.stringify({ code, status: 503, title: 'x' });

describe('server status', () => {
  it('is working for 200, asked without a token and refusing redirects', async () => {
    const { client, fetch } = setup(200, '{"status":"ok"}');
    await expect(checkServer(client)).resolves.toBe('working');
    const [url, init] = fetch.mock.calls[0] as [string, FetchInit];
    expect(url).toBe('https://club.example/api/v1/status');
    expect(init.redirect).toBe('error');
    expect(init.headers).not.toHaveProperty('Authorization');
  });

  it('is not ready for 503 not_ready', async () => {
    const { client } = setup(503, problem('not_ready'));
    await expect(checkServer(client)).resolves.toBe('notReady');
  });

  it.each([
    ['another 503', 503, problem('internal_error')],
    ["a proxy's 503 page", 503, '<html></html>'],
    ['another error', 404, problem('not_found')],
    ['a sign-in page', 200, '<html></html>'],
    ['another 200', 200, '{}'],
  ])('is unreachable for %s', async (_, status, body) => {
    const { client } = setup(status, body);
    await expect(checkServer(client)).resolves.toBe('unreachable');
  });

  it('is unreachable without a connection or an address', async () => {
    const { client, fetch } = setup(200, '');
    fetch.mockRejectedValue(new TypeError('offline'));
    await expect(checkServer(client)).resolves.toBe('unreachable');
    await expect(checkServer(undefined)).resolves.toBe('unreachable');
  });

  it.each(['en', 'fil'] as const)('has a %s string for every state', (language) => {
    for (const key of Object.values(STATE_MESSAGE)) {
      const [namespace, name] = key.split(':') as ['serverStatus' | 'errors', string];
      expect(resources[language][namespace]).toHaveProperty(name, expect.any(String));
    }
  });
});
