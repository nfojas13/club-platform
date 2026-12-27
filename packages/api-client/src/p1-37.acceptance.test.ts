/** P1-37: PATCH and DELETE of a permission set take an optional idempotency key (ADR 0020). */
import { describe, expect, it } from 'vitest';
import { createApiClient } from './client.js';
import { NetworkError } from './errors.js';
import type { FetchInit } from './platform.js';

const KEY = '00000000-0000-4000-8000-000000000001';
const URL_SET = '/permission-sets/{permissionSetId}';

/** Loses the first `lost` answers of everything but the sign-in calls. */
function setup(lost: number) {
  const seen: { method: string; headers: Record<string, string> }[] = [];
  let left = lost;
  const fetch = (url: string, init: FetchInit) => {
    const auth = url.includes('/auth/');
    if (!auth) {
      seen.push({ method: init.method, headers: init.headers });
      if (left-- > 0) return Promise.reject(new TypeError('Failed to fetch'));
    }
    const token = `h.${btoa(JSON.stringify({ sid: 's1' }))}.s`;
    return Promise.resolve({
      status: 200,
      headers: { get: () => null },
      text: () =>
        Promise.resolve(
          JSON.stringify(
            auth ? { accessToken: token, accessTokenExpiresAt: '2030-01-01T00:00:00Z' } : {},
          ),
        ),
    });
  };
  const client = createApiClient({
    baseUrl: '/api/v1',
    fetch,
    auth: { platform: 'web', lock: (work) => work() },
  });
  return { client, seen };
}

const path = { permissionSetId: 'x' };
type Client = ReturnType<typeof setup>['client'];
const CALLS: [string, (client: Client, idempotencyKey?: string) => Promise<unknown>][] = [
  [
    'PATCH',
    (client, idempotencyKey) =>
      client.request('patch', URL_SET, {
        path,
        body: { version: 1, name: 'A' },
        ...(idempotencyKey ? { idempotencyKey } : {}),
      }),
  ],
  [
    'DELETE',
    (client, idempotencyKey) =>
      client.request('delete', URL_SET, {
        path,
        query: { version: 1 },
        ...(idempotencyKey ? { idempotencyKey } : {}),
      }),
  ],
];

describe.each(CALLS)('%s a permission set', (_method, call) => {
  it('with a key is repeated with that key after a lost answer', async () => {
    const { client, seen } = setup(2);
    await call(client, KEY);
    expect(seen.map((c) => c.headers['Idempotency-Key'])).toEqual([KEY, KEY, KEY]);
  });

  it('with a key stops after three attempts', async () => {
    const { client, seen } = setup(Infinity);
    await expect(call(client, KEY)).rejects.toBeInstanceOf(NetworkError);
    expect(seen).toHaveLength(3);
  });

  it('without a key behaves as before: sent once', async () => {
    const { client, seen } = setup(Infinity);
    await expect(call(client)).rejects.toBeInstanceOf(NetworkError);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers).not.toHaveProperty('Idempotency-Key');
  });
});
