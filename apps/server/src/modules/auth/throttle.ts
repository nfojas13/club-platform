/**
 * Login throttling decisions (ADR 0017, H2 and M-B). Pure: the counts come from `login_attempts`
 * and the time is a parameter. Only failed attempts are counted.
 *
 * - per (username, IP): `pairMaxFailures` in `pairWindowSeconds`, then logins from that pair are
 *   refused, even with the right password, for a wait that doubles from `pairBaseWaitSeconds` up to
 *   `pairMaxWaitSeconds`, counted from the last failure. An attacker blocks only their own IP.
 * - per username over all IPs: past `userMaxFailures` it only delays; it never refuses.
 * - per IP over all usernames: past `ipMaxFailures` it only delays; it never refuses.
 */
export interface ThrottleConfig {
  readonly pairMaxFailures: number;
  readonly pairWindowSeconds: number;
  readonly pairBaseWaitSeconds: number;
  readonly pairMaxWaitSeconds: number;
  readonly userMaxFailures: number;
  readonly userWindowSeconds: number;
  readonly ipMaxFailures: number;
  readonly ipWindowSeconds: number;
  /** Far above ipMaxFailures: from here on logins from that address are refused before any hashing. */
  readonly ipRefuseFailures: number;
  /** How long a login waits when a delay band is exceeded. */
  readonly delayMs: number;
}

export interface ThrottleStats {
  readonly pairFailures: number;
  readonly pairLastFailureAt: Date | null;
  readonly userFailures: number;
  readonly ipFailures: number;
}

export type ThrottleDecision =
  | {
      readonly kind: 'refuse';
      readonly retryAfterSeconds: number;
      readonly reason: 'pair' | 'ip_flood';
    }
  | { readonly kind: 'allow'; readonly delayMs: number };

/** Retry-After of the flood refusal. */
export const FLOOD_RETRY_SECONDS = 60;

/** Seconds of wait after `failures` failures in the pair band; 0 below the limit. */
export function pairWaitSeconds(failures: number, config: ThrottleConfig): number {
  if (failures < config.pairMaxFailures) return 0;
  const doublings = Math.min(failures - config.pairMaxFailures, 30);
  return Math.min(config.pairMaxWaitSeconds, config.pairBaseWaitSeconds * 2 ** doublings);
}

/**
 * EXEMPTION POINT: a later "known address" or trusted-device exemption (ADR 0017, open question) is
 * a flag in `options` that skips the per-username band only. It must never skip the pair band or the
 * flood refusal. Nothing sets it yet.
 */
export interface ThrottleOptions {
  readonly skipUserBand?: boolean;
}

export function decideThrottle(
  stats: ThrottleStats,
  config: ThrottleConfig,
  now: Date,
  options: ThrottleOptions = {},
): ThrottleDecision {
  const wait = pairWaitSeconds(stats.pairFailures, config);
  if (wait > 0 && stats.pairLastFailureAt !== null) {
    const untilMs = stats.pairLastFailureAt.getTime() + wait * 1000;
    const remainingMs = untilMs - now.getTime();
    if (remainingMs > 0) {
      return {
        kind: 'refuse',
        retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
        reason: 'pair',
      };
    }
  }
  // Far over the per-address limit: answer cheaply, before hashing, and write nothing.
  if (stats.ipFailures >= config.ipRefuseFailures) {
    return { kind: 'refuse', retryAfterSeconds: FLOOD_RETRY_SECONDS, reason: 'ip_flood' };
  }
  const userBand = options.skipUserBand !== true && stats.userFailures >= config.userMaxFailures;
  const delayed = userBand || stats.ipFailures >= config.ipMaxFailures;
  return { kind: 'allow', delayMs: delayed ? config.delayMs : 0 };
}
