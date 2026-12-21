/** SQLSTATE codes of failures that are cured by running the whole transaction again. */
export const RETRYABLE_SQL_STATES = ['40P01', '40001'] as const;

/**
 * The SQLSTATE when the error is a deadlock (40P01) or a serialization failure (40001), and
 * undefined for anything else. Other errors are never retried: a retry would repeat the error, or
 * worse, repeat a side effect.
 */
export function retryableSqlState(err: unknown): string | undefined {
  // Drizzle wraps the error of `pg` and keeps it as `cause`.
  for (let depth = 0; depth < 3 && typeof err === 'object' && err !== null; depth++) {
    const code: unknown = 'code' in err ? err.code : undefined;
    const state = RETRYABLE_SQL_STATES.find((s) => s === code);
    if (state !== undefined) return state;
    err = (err as { cause?: unknown }).cause;
  }
  return undefined;
}

export interface BackoffPolicy {
  readonly baseMs: number;
  readonly capMs: number;
}

export const DEFAULT_BACKOFF: BackoffPolicy = { baseMs: 25, capMs: 1000 };

/**
 * "Full jitter": a random wait between 0 and min(cap, base * 2^(attempt-1)). Several transactions
 * that collided do not retry at the same moment and collide again.
 * `random` returns a number in [0, 1).
 */
export function backoffDelayMs(
  attempt: number,
  random: () => number,
  policy: BackoffPolicy = DEFAULT_BACKOFF,
): number {
  const ceiling = Math.min(policy.capMs, policy.baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(random() * ceiling);
}
