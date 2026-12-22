import { describe, expect, it } from 'vitest';
import { captureLogger } from '../../test/helpers.js';
import type { OutboxRepository } from '../db/outbox/index.js';
import { OutboxPurger } from './purger.js';

const { logger, capture } = captureLogger();

describe('OutboxPurger', () => {
  it('purges when it starts and again on the interval, and stops cleanly', async () => {
    const calls: number[] = [];
    let batches = 0;
    const repository = {
      purge: (o: { retentionDays: number; emptyEventRetentionDays: number }) => {
        calls.push(o.retentionDays);
        expect(o.emptyEventRetentionDays).toBe(180);
        // Two batches have rows, the third is empty: one run is three calls.
        batches += 1;
        return Promise.resolve(batches % 3 === 0 ? 0 : 3);
      },
    } as unknown as OutboxRepository;
    const purger = new OutboxPurger(repository, logger, { retentionDays: 10, intervalMs: 20 });
    purger.start();
    purger.start();
    await new Promise((resolve) => setTimeout(resolve, 90));
    await purger.stop();
    const seen = calls.length;
    expect(seen).toBeGreaterThanOrEqual(3);
    expect(batches % 3).toBeLessThanOrEqual(2);
    expect(new Set(calls)).toEqual(new Set([10]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.length).toBe(seen);
  });

  it('logs a failure without secrets and carries on', async () => {
    const repository = {
      purge: () => Promise.reject(new Error('password=hunter2 SELECT 1')),
    } as unknown as OutboxRepository;
    const purger = new OutboxPurger(repository, logger);
    await expect(purger.runOnce()).resolves.toBe(0);
    expect(capture.text).toContain('outbox purge failed');
    expect(capture.text).not.toContain('hunter2');
  });

  it('refuses a retention under 7 days', () => {
    const repository = {} as OutboxRepository;
    expect(() => new OutboxPurger(repository, logger, { retentionDays: 6 })).toThrow(RangeError);
    expect(() => new OutboxPurger(repository, logger, { retentionDays: 7.5 })).toThrow(RangeError);
    expect(() => new OutboxPurger(repository, logger, { emptyEventRetentionDays: 29 })).toThrow(
      RangeError,
    );
    expect(() => new OutboxPurger(repository, logger, { batchLimit: 10 })).toThrow(RangeError);
  });
});
