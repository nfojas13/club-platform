// P1-29 and ADR 0017 "Public status": 200 {status: ok} is working, 503 not_ready is not ready, and
// any other answer, or none, is not available.
import type { FetchLike } from '@club/api-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkServer } from '../src/features/server-status/checkServer';
import { createClient } from '../src/platform/client';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function ask(fetch: FetchLike) {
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
  return checkServer(client);
}

const answer = (status: number, body: string): FetchLike =>
  vi.fn<FetchLike>(() =>
    Promise.resolve({ status, headers: { get: () => null }, text: () => Promise.resolve(body) }),
  );
const problem = (status: number, code: string) => JSON.stringify({ status, code, title: 'x' });

/** Lets the client's retries and time limits run out. */
async function settled<T>(promise: Promise<T>) {
  await vi.advanceTimersByTimeAsync(120_000);
  return promise;
}

describe('server health', () => {
  it.each([
    [204, ''],
    [200, ''],
    [200, '{"status":"degraded"}'],
    [200, 'null'],
    [301, ''],
    [302, ''],
    [307, ''],
    [401, problem(401, 'unauthenticated')],
    [403, problem(403, 'forbidden')],
    [429, problem(429, 'rate_limited')],
    [500, problem(500, 'internal_error')],
    [500, problem(500, 'not_ready')],
    [502, ''],
    [503, ''],
    [504, ''],
  ])('%i %s is unreachable', async (status, body) => {
    await expect(settled(ask(answer(status, body)))).resolves.toBe('unreachable');
  });

  it('503 not_ready is not ready, also after the retries', async () => {
    await expect(settled(ask(answer(503, problem(503, 'not_ready'))))).resolves.toBe('notReady');
  });

  it('a server that never answers ends as unreachable', async () => {
    await expect(settled(ask(() => new Promise(() => {})))).resolves.toBe('unreachable');
  });

  it('a refused redirect (the platform fetch throws) is unreachable', async () => {
    const refused = () => Promise.reject(new TypeError('Redirect is not allowed'));
    await expect(settled(ask(refused))).resolves.toBe('unreachable');
  });
});
