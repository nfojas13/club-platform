/**
 * When a failed outbox delivery is tried again. Pure: the caller supplies the random number, so
 * the schedule can be tested exactly.
 */

export interface OutboxRetryPolicy {
  /** Longest wait before the second try, before jitter. */
  readonly baseDelayMs: number;
  /** The wait never exceeds this, before jitter. */
  readonly maxDelayMs: number;
  /** Tries in all, the first one included. After this many failures the delivery stays failed. */
  readonly maxAttempts: number;
}

/**
 * 5 s, 10 s, 20 s ... capped at 15 minutes; ten tries span a little over an hour, long enough for
 * a restart or a short outage of a consumer, short enough that a broken one is seen the same day.
 */
export const DEFAULT_OUTBOX_RETRY: OutboxRetryPolicy = {
  baseDelayMs: 5_000,
  maxDelayMs: 15 * 60_000,
  maxAttempts: 10,
};

function assertPolicy(policy: OutboxRetryPolicy): void {
  const { baseDelayMs, maxDelayMs, maxAttempts } = policy;
  if (
    !Number.isSafeInteger(baseDelayMs) ||
    !Number.isSafeInteger(maxDelayMs) ||
    !Number.isSafeInteger(maxAttempts) ||
    baseDelayMs < 1 ||
    maxDelayMs < baseDelayMs ||
    maxAttempts < 1
  ) {
    throw new RangeError('invalid outbox retry policy');
  }
}

/**
 * Wait, in milliseconds, after the `attempt`-th failure (1 for the first). Exponential with
 * "equal jitter": half of the capped delay is fixed and the other half is random, so many
 * deliveries that failed together do not come back together, and the wait never shrinks to
 * nothing. `random` returns a number from 0 (included) up to 1 (excluded), like `Math.random`.
 */
export function outboxRetryDelayMs(
  attempt: number,
  policy: OutboxRetryPolicy,
  random: () => number,
): number {
  assertPolicy(policy);
  if (!Number.isSafeInteger(attempt) || attempt < 1)
    throw new RangeError('attempt must be 1 or more');
  const sample = random();
  if (!(sample >= 0 && sample < 1)) throw new RangeError('random must be in [0, 1)');
  // 2 ** n becomes Infinity for a huge n, and the minimum then picks the cap.
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.min(attempt - 1, 60));
  const half = Math.floor(ceiling / 2);
  return half + Math.floor(sample * (ceiling - half));
}

/** True while another try is allowed after `attemptsMade` tries. */
export function outboxHasAttemptsLeft(attemptsMade: number, policy: OutboxRetryPolicy): boolean {
  assertPolicy(policy);
  return attemptsMade < policy.maxAttempts;
}
