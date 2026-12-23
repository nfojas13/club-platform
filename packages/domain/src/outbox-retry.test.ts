import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OUTBOX_RETRY,
  outboxHasAttemptsLeft,
  outboxRetryDelayMs,
  type OutboxRetryPolicy,
} from './outbox-retry.js';

const never = () => 0;
const almostOne = () => 0.999999999;

describe('outboxRetryDelayMs', () => {
  it('doubles the delay each time: the lowest and highest wait of every attempt', () => {
    const lowest = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) =>
      outboxRetryDelayMs(n, DEFAULT_OUTBOX_RETRY, never),
    );
    expect(lowest).toEqual([
      2500, 5000, 10000, 20000, 40000, 80000, 160000, 320000, 450000, 450000,
    ]);
    const highest = [1, 2, 3, 4, 10].map((n) =>
      outboxRetryDelayMs(n, DEFAULT_OUTBOX_RETRY, almostOne),
    );
    expect(highest).toEqual([4999, 9999, 19999, 39999, 899999]);
  });

  it('stays between half the capped delay and the capped delay, whatever the random number', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5000 }),
        fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
        (attempt, sample) => {
          const ceiling = Math.min(900_000, 5000 * 2 ** Math.min(attempt - 1, 60));
          const delay = outboxRetryDelayMs(attempt, DEFAULT_OUTBOX_RETRY, () => sample);
          expect(delay).toBeGreaterThanOrEqual(Math.floor(ceiling / 2));
          expect(delay).toBeLessThanOrEqual(ceiling);
        },
      ),
    );
  });

  it('never decreases for the same random number as the attempts grow', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
        fc.integer({ min: 1, max: 100 }),
        (sample, attempt) => {
          const a = outboxRetryDelayMs(attempt, DEFAULT_OUTBOX_RETRY, () => sample);
          const b = outboxRetryDelayMs(attempt + 1, DEFAULT_OUTBOX_RETRY, () => sample);
          expect(b).toBeGreaterThanOrEqual(a);
        },
      ),
    );
  });

  it('refuses a bad attempt, random number or policy', () => {
    const policy = DEFAULT_OUTBOX_RETRY;
    expect(() => outboxRetryDelayMs(0, policy, never)).toThrow(RangeError);
    expect(() => outboxRetryDelayMs(1.5, policy, never)).toThrow(RangeError);
    expect(() => outboxRetryDelayMs(1, policy, () => 1)).toThrow(RangeError);
    expect(() => outboxRetryDelayMs(1, policy, () => -0.1)).toThrow(RangeError);
    expect(() => outboxRetryDelayMs(1, policy, () => Number.NaN)).toThrow(RangeError);
    const bad: OutboxRetryPolicy[] = [
      { ...policy, baseDelayMs: 0 },
      { ...policy, maxDelayMs: 1000 },
      { ...policy, maxAttempts: 0 },
      { ...policy, baseDelayMs: 1.5 },
    ];
    for (const one of bad) expect(() => outboxRetryDelayMs(1, one, never)).toThrow(RangeError);
  });
});

describe('outboxHasAttemptsLeft', () => {
  it('allows tries until the limit is reached', () => {
    const policy = { ...DEFAULT_OUTBOX_RETRY, maxAttempts: 3 };
    expect([0, 1, 2, 3, 4].map((n) => outboxHasAttemptsLeft(n, policy))).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });

  it('refuses a bad policy', () => {
    expect(() => outboxHasAttemptsLeft(1, { ...DEFAULT_OUTBOX_RETRY, maxAttempts: 0 })).toThrow(
      RangeError,
    );
  });
});
