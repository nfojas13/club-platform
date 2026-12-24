import { expect, it, vi } from 'vitest';
import type { Database } from '../../db/index.js';
import { existingBranches } from '../../db/realtime.js';
import { OUTBOX_CONSUMER_NAMES, type OutboxEventEnvelope } from '../../outbox/index.js';
import { RealtimeConsumer } from './realtime.consumer.js';
import { AddressBuckets, TokenBucket } from './token-bucket.js';

const ID = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c01';

const event = (overrides: Partial<OutboxEventEnvelope> = {}): OutboxEventEnvelope => ({
  eventId: ID,
  type: 'branch.updated',
  schemaVersion: 1,
  aggregateType: 'branch',
  aggregateId: ID,
  payload: { branchId: ID, version: 2 },
  occurredAt: new Date('2026-12-24T06:00:00Z'),
  attempt: 1,
  ...overrides,
});

it('the worker consumer is registered, ignores other types and refuses bad events', async () => {
  const withTransaction = vi.fn(() => Promise.resolve());
  const consumer = new RealtimeConsumer({ withTransaction } as unknown as Database);
  expect(OUTBOX_CONSUMER_NAMES).toContain(consumer.name);
  await consumer.handle(event({ type: 'payment.confirmed' }));
  expect(withTransaction).not.toHaveBeenCalled();
  for (const bad of [
    event({ schemaVersion: 2 }),
    event({ payload: { branchId: ID, version: 2, extra: 1 } }),
  ]) {
    await expect(consumer.handle(bad)).rejects.toThrow('not a branch.updated event');
  }
  await consumer.handle(event());
  expect(withTransaction).toHaveBeenCalledOnce();
});

it('the rate limit allows a burst and then refills', () => {
  let now = 0;
  const bucket = new TokenBucket(2, 2, () => now);
  expect([bucket.take(), bucket.take(), bucket.take()]).toEqual([true, true, false]);
  now = 500;
  expect([bucket.take(), bucket.take()]).toEqual([true, false]);
});

it('the address table drops full buckets and never grows past its bound', () => {
  let now = 0;
  const buckets = new AddressBuckets(1, 1, 2, () => now);
  expect([buckets.take('a'), buckets.take('a'), buckets.take('b')]).toEqual([true, false, true]);
  // A new address is served, at the cost of the oldest entry.
  expect(buckets.take('c')).toBe(true);
  expect(buckets.count).toBe(2);
  buckets.prune();
  expect(buckets.count).toBe(2);
  now = 1_000;
  buckets.prune();
  expect(buckets.count).toBe(0);
});

it('looks branches up with one query', async () => {
  const execute = vi.fn(() => Promise.resolve({ rows: [{ id: ID }] }));
  const database = {
    withTransaction: (_options: unknown, work: (tx: unknown) => unknown) =>
      work({ db: { execute } }),
  } as unknown as Database;
  expect(await existingBranches(database, [ID, ID, ID])).toEqual(new Set([ID]));
  expect(execute).toHaveBeenCalledOnce();
  expect(await existingBranches(database, [])).toEqual(new Set());
  expect(execute).toHaveBeenCalledOnce();
});
