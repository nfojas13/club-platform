/**
 * Lost connections (ADR 0024): how long the server has been able to hear the PCs, and whether a
 * PC that comes back may still resume. Pure: the caller reads the clocks.
 */

export interface ServerAvailability {
  /** The monotonic time from which the PCs could be heard without a break. */
  readonly since: number;
  /** The clocks at the last observation: the process's and the database's. */
  readonly lastMs: number;
  readonly lastDbMs: number;
}

/**
 * One observation. A first one, or a gap of more than `maxGapMs` on either clock since the last
 * one, starts availability again: the process stalled, the machine slept, the database clock was
 * moved forward, or nothing could be observed. A caller that failed to reach the database passes
 * no `previous` next time.
 */
export function observeAvailability(
  previous: ServerAvailability | undefined,
  nowMs: number,
  dbNowMs: number,
  maxGapMs: number,
): ServerAvailability {
  const unbroken =
    previous !== undefined &&
    nowMs - previous.lastMs <= maxGapMs &&
    dbNowMs - previous.lastDbMs <= maxGapMs;
  return { since: unbroken ? previous.since : nowMs, lastMs: nowMs, lastDbMs: dbNowMs };
}

/**
 * Whether the server may hold a PC's silence against it: the PC has been silent for the
 * threshold, and the server has been listening for at least as long. That is the threshold
 * counted from the later of the last heartbeat and the time the server became available.
 */
export function silentLongEnough(
  silentMs: number,
  availableForMs: number,
  thresholdMs: number,
): boolean {
  return Math.min(silentMs, availableForMs) >= thresholdMs;
}

/** A PC that lost contact longer ago than the limit does not resume (Q36). */
export function mayResume(silentMs: number, limitMs: number): boolean {
  return silentMs <= limitMs;
}
