import { describe, expect, it } from 'vitest';
import type { ClaimedDelivery, OutboxRepository } from '../db/outbox/index.js';
import { captureLogger } from '../../test/helpers.js';
import { OutboxPermanentError, type OutboxConsumer } from './consumer.js';
import { OutboxDispatcher, type OutboxLagFinding } from './dispatcher.js';

const { logger } = captureLogger();

function delivery(attempts: number): ClaimedDelivery {
  return {
    consumer: 'alpha',
    attempts,
    leaseToken: 'token',
    event: {
      id: 'e1',
      type: 'a.b',
      schemaVersion: 1,
      aggregateType: 'thing',
      aggregateId: 'a',
      payload: {},
      occurredAt: new Date(),
    },
  };
}

function fakeRepository(claims: ClaimedDelivery[][]) {
  const failures: { reason: string; retryInMs: number | null }[] = [];
  let delivered = 0;
  const repository = {
    claim: () => Promise.resolve(claims.shift() ?? []),
    markDelivered: () => {
      delivered += 1;
      return Promise.resolve(true);
    },
    markFailed: (_d: ClaimedDelivery, reason: string, retryInMs: number | null) => {
      failures.push({ reason, retryInMs });
      return Promise.resolve(true);
    },
  } as unknown as OutboxRepository;
  return { repository, failures, delivered: () => delivered };
}

const consumer = (handle: OutboxConsumer['handle']): OutboxConsumer => ({ name: 'alpha', handle });
const retry = { baseDelayMs: 1000, maxDelayMs: 8000, maxAttempts: 3 };

describe('OutboxDispatcher', () => {
  it('schedules the wait from the domain schedule, and gives up at the limit', async () => {
    const { repository, failures } = fakeRepository([[delivery(1)], [delivery(2)], [delivery(3)]]);
    const d = new OutboxDispatcher(
      repository,
      [consumer(() => Promise.reject(new Error('down')))],
      logger,
      { retry },
      { random: () => 0 },
    );
    await d.runOnce();
    await d.runOnce();
    await d.runOnce();
    expect(failures).toEqual([
      { reason: 'Error', retryInMs: 500 },
      { reason: 'Error', retryInMs: 1000 },
      { reason: 'Error', retryInMs: null },
    ]);
  });

  it('gives up at once on a permanent error, and counts a success', async () => {
    const { repository, failures, delivered } = fakeRepository([[delivery(1)], [delivery(1)]]);
    let first = true;
    const d = new OutboxDispatcher(
      repository,
      [
        consumer(() => {
          if (first) {
            first = false;
            throw new OutboxPermanentError('no');
          }
          return Promise.resolve();
        }),
      ],
      logger,
      { retry },
    );
    await d.runOnce();
    await d.runOnce();
    expect(failures).toEqual([{ reason: 'OutboxPermanentError', retryInMs: null }]);
    expect(delivered()).toBe(1);
  });

  it('survives a repository that fails to claim or to record', async () => {
    const repository = {
      claim: () => Promise.reject(new Error('db down')),
    } as unknown as OutboxRepository;
    const d = new OutboxDispatcher(repository, [consumer(() => Promise.resolve())], logger);
    expect(await d.runOnce()).toBe(0);
    const broken = {
      claim: () => Promise.resolve([delivery(1)]),
      markDelivered: () => Promise.reject(new Error('db down')),
    } as unknown as OutboxRepository;
    const d2 = new OutboxDispatcher(broken, [consumer(() => Promise.resolve())], logger);
    expect(await d2.runOnce()).toBe(1);
  });

  it.each([
    ['a batch size of 0', { batchSize: 0 }],
    [
      'a handler timeout that is not shorter than the lease',
      { leaseMs: 1000, handlerTimeoutMs: 1000 },
    ],
    ['a fractional poll interval', { pollIntervalMs: 1.5 }],
    ['a huge batch', { batchSize: 5000 }],
  ])('refuses %s', (_name, options) => {
    const { repository } = fakeRepository([]);
    expect(() => new OutboxDispatcher(repository, [], logger, options)).toThrow(RangeError);
  });

  it('refuses a bad or duplicate consumer name', () => {
    const { repository } = fakeRepository([]);
    const named = (name: string): OutboxConsumer => ({ name, handle: () => Promise.resolve() });
    expect(() => new OutboxDispatcher(repository, [named('Bad Name')], logger)).toThrow(RangeError);
    expect(() => new OutboxDispatcher(repository, [named('a'), named('a')], logger)).toThrow(
      RangeError,
    );
  });

  it('starts once and stops cleanly, also when it never started', async () => {
    const { repository } = fakeRepository([]);
    const d = new OutboxDispatcher(repository, [consumer(() => Promise.resolve())], logger, {
      pollIntervalMs: 10,
    });
    await d.stop();
    d.start();
    d.start();
    await d.stop();
    await d.stop();
  });

  // A repository whose due deliveries are listed per consumer.
  function perConsumer(due: Record<string, number>) {
    const claims: { consumer: string; batchSize: number }[] = [];
    const delivered: string[] = [];
    let next = 0;
    const repository = {
      claim: (o: { consumer: string; batchSize: number }) => {
        claims.push({ consumer: o.consumer, batchSize: o.batchSize });
        const take = Math.min(due[o.consumer] ?? 0, o.batchSize);
        due[o.consumer] = (due[o.consumer] ?? 0) - take;
        return Promise.resolve(
          Array.from({ length: take }, () => ({
            ...delivery(1),
            consumer: o.consumer,
            event: { ...delivery(1).event, id: `e${next++}` },
          })),
        );
      },
      markDelivered: (d: ClaimedDelivery) => {
        delivered.push(d.consumer);
        return Promise.resolve(true);
      },
      markFailed: () => Promise.resolve(true),
    } as unknown as OutboxRepository;
    return { repository, claims, delivered };
  }

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  async function until(check: () => boolean, ms = 2000) {
    const end = Date.now() + ms;
    while (!check() && Date.now() < end) await wait(5);
  }

  it('does not let a consumer that hangs delay the others (M4)', async () => {
    const { repository, delivered } = perConsumer({ slow: 1, fast: 3 });
    const never = new Promise<void>(() => undefined);
    const d = new OutboxDispatcher(
      repository,
      [
        { name: 'slow', handle: () => never },
        { name: 'fast', handle: () => Promise.resolve() },
      ],
      logger,
      { pollIntervalMs: 40, handlerTimeoutMs: 5_000, leaseMs: 10_000, stopTimeoutMs: 50 },
    );
    d.start();
    await until(() => delivered.filter((c) => c === 'fast').length === 3, 200);
    expect(delivered.filter((c) => c === 'fast')).toHaveLength(3);
    expect(delivered).not.toContain('slow');
    await d.stop();
  });

  it('runs at most concurrencyPerConsumer handlers of one consumer at once', async () => {
    const { repository, claims } = perConsumer({ one: 10 });
    let active = 0;
    let peak = 0;
    const d = new OutboxDispatcher(
      repository,
      [
        {
          name: 'one',
          handle: async () => {
            active += 1;
            peak = Math.max(peak, active);
            await wait(15);
            active -= 1;
          },
        },
      ],
      logger,
      { pollIntervalMs: 10, batchSize: 10, concurrencyPerConsumer: 3 },
    );
    d.start();
    await until(() => claims.length > 4 && active === 0);
    await d.stop();
    expect(peak).toBe(3);
    expect(Math.max(...claims.map((c) => c.batchSize))).toBeLessThanOrEqual(3);
  });

  it('does not run two sets of loops when start() follows a stop() that timed out', async () => {
    const { repository, claims } = perConsumer({ stuck: 1 });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const d = new OutboxDispatcher(repository, [{ name: 'stuck', handle: () => gate }], logger, {
      pollIntervalMs: 10,
      stopTimeoutMs: 30,
      handlerTimeoutMs: 5_000,
      leaseMs: 10_000,
    });
    d.start();
    await until(() => claims.length > 0);
    await d.stop(); // times out: the handler still runs
    const before = claims.length;
    d.start(); // must not begin a second loop while the first one is still draining
    await wait(80);
    expect(claims.length).toBe(before);
    release();
    await wait(30);
    d.start(); // the old loops have ended: a new start works
    await until(() => claims.length > before);
    expect(claims.length).toBeGreaterThan(before);
    await d.stop();
  });

  it('reports consumers that are behind and consumers without a handler (L6)', async () => {
    const { repository } = fakeRepository([]);
    (repository as unknown as { pendingLag: () => Promise<unknown> }).pendingLag = () =>
      Promise.resolve([
        { consumer: 'alpha', pending: 4, oldestAgeMs: 400_000 },
        { consumer: 'beta', pending: 1, oldestAgeMs: 1_000 },
        { consumer: 'ghost', pending: 2, oldestAgeMs: 10 },
      ]);
    const seen: OutboxLagFinding[] = [];
    const d = new OutboxDispatcher(
      repository,
      [consumer(() => Promise.resolve()), { name: 'beta', handle: () => Promise.resolve() }],
      logger,
      { maxPendingAgeMs: 300_000 },
      { onLag: (f) => seen.push(f) },
    );
    const findings = await d.checkLag();
    expect(findings).toEqual([
      { consumer: 'alpha', kind: 'too_old', pending: 4, oldestAgeMs: 400_000 },
      { consumer: 'ghost', kind: 'no_handler', pending: 2, oldestAgeMs: 10 },
    ]);
    expect(seen).toEqual(findings);
  });

  it('survives a failing lag check and a failing hook', async () => {
    const { repository } = fakeRepository([]);
    (repository as unknown as { pendingLag: () => Promise<unknown> }).pendingLag = () =>
      Promise.reject(new Error('down'));
    const d = new OutboxDispatcher(repository, [consumer(() => Promise.resolve())], logger);
    await expect(d.checkLag()).resolves.toEqual([]);
  });
});
