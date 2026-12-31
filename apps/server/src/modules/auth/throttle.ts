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
export function pairWaitSeconds(
  failures: number,
  config: Pick<ThrottleConfig, 'pairMaxFailures' | 'pairBaseWaitSeconds' | 'pairMaxWaitSeconds'>,
): number {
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

/** Limits of member passwords typed at PCs (P2-11, contract of `/client/login`). */
export interface MemberThrottleConfig {
  /** All three layers count the failures of this long. */
  readonly windowSeconds: number;
  readonly pairMaxFailures: number;
  readonly pairBaseWaitSeconds: number;
  readonly pairMaxWaitSeconds: number;
  /** Above this many failures of one name over all PCs, one attempt per `nameSpacingSeconds`. */
  readonly nameMaxFailures: number;
  readonly nameSpacingSeconds: number;
  /** Above this many failures of one address, each attempt is delayed. */
  readonly ipMaxFailures: number;
  readonly delayMs: number;
}

export interface MemberThrottleStats {
  readonly pairFailures: number;
  readonly pairLastFailureAt: Date | null;
  readonly nameFailures: number;
  readonly nameLastFailureAt: Date | null;
  readonly ipFailures: number;
}

export type MemberThrottleDecision =
  | {
      readonly kind: 'refuse';
      readonly retryAfterSeconds: number;
      /** The layer with the longer wait. */
      readonly scope: 'pc' | 'name';
    }
  | { readonly kind: 'allow'; readonly delayMs: number };

/**
 * The (name, PC) pair is refused for a wait that doubles; the name over all PCs is slowed to one
 * attempt per spacing and the address is delayed. The last two never lock.
 */
export function decideMemberThrottle(
  stats: MemberThrottleStats,
  config: MemberThrottleConfig,
  now: Date,
): MemberThrottleDecision {
  const until = (last: Date | null, seconds: number): number =>
    last === null || seconds === 0 ? 0 : last.getTime() + seconds * 1000 - now.getTime();
  const pairMs = until(stats.pairLastFailureAt, pairWaitSeconds(stats.pairFailures, config));
  const nameMs =
    stats.nameFailures > config.nameMaxFailures
      ? until(stats.nameLastFailureAt, config.nameSpacingSeconds)
      : 0;
  const remainingMs = Math.max(pairMs, nameMs);
  if (remainingMs > 0) {
    return {
      kind: 'refuse',
      retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
      scope: nameMs > pairMs ? 'name' : 'pc',
    };
  }
  return { kind: 'allow', delayMs: stats.ipFailures > config.ipMaxFailures ? config.delayMs : 0 };
}
