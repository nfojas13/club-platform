import { z } from 'zod';
import { absent, integer, optional, parseEnv } from '../../common/config/config.js';
import { isSocketPath, SOCKET_PATH_MESSAGE } from '../../lan-helper/protocol.js';
import type { MemberThrottleConfig } from '../auth/index.js';

/** A lower-case DNS name, with a port unless it is 443 (the setup code's form, ADR 0027). */
const SERVER_NAME = /^[a-z0-9.-]{1,253}(:[0-9]{1,5})?$/;
const SERVER_NAME_MESSAGE = 'must be the name in the server certificate, with a port if not 443';

const envSchema = z.object({
  PC_SERVER_NAME: z.preprocess(
    (v) => (absent(v) ? undefined : String(v).toLowerCase()),
    z
      .string()
      .regex(SERVER_NAME, { error: SERVER_NAME_MESSAGE })
      .refine(
        (v) => Number(v.split(':')[1] ?? 443) >= 1 && Number(v.split(':')[1] ?? 443) <= 65535,
        {
          error: SERVER_NAME_MESSAGE,
        },
      )
      .optional(),
  ),
  // The LAN helper's local socket (P2-15, ADR 0025). Left out: PCs cannot be woken.
  LAN_HELPER_SOCKET: z.preprocess(
    (v) => (absent(v) ? undefined : v),
    z
      .string()
      .refine((v) => isSocketPath(v), { error: SOCKET_PATH_MESSAGE })
      .optional(),
  ),
  // A branch holds at most this many active PCs (409 device_limit), so a leaked key cannot fill it.
  PC_MAX_ACTIVE_PER_BRANCH: optional(
    integer(1, 9_999, 'must be a whole number from 1 to 9999'),
    '500',
  ),
  // At most this many new PCs per branch within the window (429 rate_limited). Known PCs do not count.
  PC_ADD_MAX_PER_BRANCH: optional(
    integer(1, 10_000, 'must be a whole number from 1 to 10000'),
    '250',
  ),
  PC_ADD_WINDOW_SECONDS: optional(
    integer(1, 86_400, 'must be a whole number from 1 to 86400'),
    '600',
  ),
  // Wrong staff codes (429 rate_limited): at most this many per PC, and per branch over all PCs,
  // within their windows.
  STAFF_CODE_PC_MAX_FAILURES: optional(
    integer(1, 100, 'must be a whole number from 1 to 100'),
    '5',
  ),
  STAFF_CODE_PC_WINDOW_SECONDS: optional(
    integer(1, 86_400, 'must be a whole number from 1 to 86400'),
    '300',
  ),
  STAFF_CODE_BRANCH_MAX_FAILURES: optional(
    integer(1, 1_000, 'must be a whole number from 1 to 1000'),
    '20',
  ),
  STAFF_CODE_BRANCH_WINDOW_SECONDS: optional(
    integer(1, 86_400, 'must be a whole number from 1 to 86400'),
    '900',
  ),
  // Wrong member passwords at PCs (P2-11): per (name, PC) refused; per name over all PCs slowed to
  // one attempt per spacing; per client address delayed. All three count one window.
  MEMBER_LOGIN_WINDOW_SECONDS: optional(
    integer(60, 86_400, 'must be a whole number from 60 to 86400'),
    '900',
  ),
  MEMBER_LOGIN_PC_MAX_FAILURES: optional(
    integer(1, 100, 'must be a whole number from 1 to 100'),
    '5',
  ),
  MEMBER_LOGIN_PC_BASE_WAIT_SECONDS: optional(
    integer(1, 3600, 'must be a whole number from 1 to 3600'),
    '30',
  ),
  MEMBER_LOGIN_PC_MAX_WAIT_SECONDS: optional(
    integer(1, 86_400, 'must be a whole number from 1 to 86400'),
    '900',
  ),
  MEMBER_LOGIN_NAME_MAX_FAILURES: optional(
    integer(1, 100_000, 'must be a whole number from 1 to 100000'),
    '20',
  ),
  MEMBER_LOGIN_NAME_SPACING_SECONDS: optional(
    integer(1, 3600, 'must be a whole number from 1 to 3600'),
    '30',
  ),
  MEMBER_LOGIN_IP_MAX_FAILURES: optional(
    integer(1, 1_000_000, 'must be a whole number from 1 to 1000000'),
    '50',
  ),
  // Below the 5 s a PC gives a call.
  MEMBER_LOGIN_IP_DELAY_MS: optional(
    integer(0, 4_000, 'must be a whole number from 0 to 4000'),
    '2000',
  ),
  // Proof questions and hellos, each, per client address: a burst, then a steady rate. A whole club
  // can reach the server through one address, so the burst is well above 200 PCs.
  PC_REQUEST_BURST: optional(integer(1, 100_000, 'must be a whole number from 1 to 100000'), '600'),
  PC_REQUESTS_PER_SECOND: optional(
    integer(1, 10_000, 'must be a whole number from 1 to 10000'),
    '10',
  ),
  // Upgrades of the host socket per client address: a burst, then a steady rate. A whole club can
  // share one address and must be back quickly after a server restart.
  HOST_UPGRADE_BURST: optional(
    integer(1, 100_000, 'must be a whole number from 1 to 100000'),
    '600',
  ),
  HOST_UPGRADES_PER_SECOND: optional(
    integer(1, 10_000, 'must be a whole number from 1 to 10000'),
    '20',
  ),
  // What one signed-in PC may ask (device routes and socket authentications): a burst, then a
  // steady rate.
  DEVICE_REQUEST_BURST: optional(
    integer(1, 100_000, 'must be a whole number from 1 to 100000'),
    '60',
  ),
  DEVICE_REQUESTS_PER_SECOND: optional(
    integer(1, 10_000, 'must be a whole number from 1 to 10000'),
    '2',
  ),
});

export interface DevicesConfig {
  /** Undefined: setup codes cannot be made until it is configured. */
  readonly serverName: string | undefined;
  /** Undefined: no LAN helper, so waking a PC answers `wake_unavailable`. */
  readonly lanHelperSocket: string | undefined;
  readonly maxActivePerBranch: number;
  readonly maxNewPerBranch: number;
  readonly newWindowSeconds: number;
  /** Limits of wrong staff codes (P2-08). */
  readonly staffCode: {
    readonly pcMaxFailures: number;
    readonly pcWindowSeconds: number;
    readonly branchMaxFailures: number;
    readonly branchWindowSeconds: number;
  };
  /** Limits of member passwords (P2-11). */
  readonly memberLogin: MemberThrottleConfig;
  readonly requestBurst: number;
  readonly requestsPerSecond: number;
  readonly hostUpgradeBurst: number;
  readonly hostUpgradesPerSecond: number;
  readonly deviceRequestBurst: number;
  readonly deviceRequestsPerSecond: number;
  /** PC requests that may wait for a database connection; more are refused at once. */
  readonly maxWaiting: number;
  /** How long one waits. Below the 5 s the client gives a call. */
  readonly waitMs: number;
  /** The check for lost connections (P2-12). Set in code; `intervalMs` 0 runs no timer. */
  readonly lostSessions: {
    readonly intervalMs: number;
    /** A longer pause between two rounds starts the server's availability again. */
    readonly maxGapMs: number;
  };
  /** The process's monotonic clock in milliseconds, which availability is measured on. */
  readonly monotonicNow: () => number;
  /** Raised in code only, for a change to the protocol that cannot be made by adding (ADR 0027). */
  readonly minClientVersion: string;
}

/** The host (with a non-default port) of the only https origin of the manager web app, if one. */
function nameFromOrigins(origins: string): string | undefined {
  const hosts = origins
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.startsWith('https://') && URL.canParse(origin))
    .map((origin) => new URL(origin).host);
  const [host] = hosts;
  return hosts.length === 1 && host !== undefined && SERVER_NAME.test(host) ? host : undefined;
}

export function loadDevicesConfig(
  env: Readonly<Record<string, string | undefined>>,
): DevicesConfig {
  const v = parseEnv(envSchema, env);
  const name = v.PC_SERVER_NAME ?? nameFromOrigins(env.AUTH_ALLOWED_ORIGINS ?? '');
  return {
    serverName: name?.replace(/:443$/, ''),
    lanHelperSocket: v.LAN_HELPER_SOCKET,
    maxActivePerBranch: v.PC_MAX_ACTIVE_PER_BRANCH,
    maxNewPerBranch: v.PC_ADD_MAX_PER_BRANCH,
    newWindowSeconds: v.PC_ADD_WINDOW_SECONDS,
    staffCode: {
      pcMaxFailures: v.STAFF_CODE_PC_MAX_FAILURES,
      pcWindowSeconds: v.STAFF_CODE_PC_WINDOW_SECONDS,
      branchMaxFailures: v.STAFF_CODE_BRANCH_MAX_FAILURES,
      branchWindowSeconds: v.STAFF_CODE_BRANCH_WINDOW_SECONDS,
    },
    memberLogin: {
      windowSeconds: v.MEMBER_LOGIN_WINDOW_SECONDS,
      pairMaxFailures: v.MEMBER_LOGIN_PC_MAX_FAILURES,
      pairBaseWaitSeconds: v.MEMBER_LOGIN_PC_BASE_WAIT_SECONDS,
      pairMaxWaitSeconds: v.MEMBER_LOGIN_PC_MAX_WAIT_SECONDS,
      nameMaxFailures: v.MEMBER_LOGIN_NAME_MAX_FAILURES,
      nameSpacingSeconds: v.MEMBER_LOGIN_NAME_SPACING_SECONDS,
      ipMaxFailures: v.MEMBER_LOGIN_IP_MAX_FAILURES,
      delayMs: v.MEMBER_LOGIN_IP_DELAY_MS,
    },
    requestBurst: v.PC_REQUEST_BURST,
    requestsPerSecond: v.PC_REQUESTS_PER_SECOND,
    hostUpgradeBurst: v.HOST_UPGRADE_BURST,
    hostUpgradesPerSecond: v.HOST_UPGRADES_PER_SECOND,
    deviceRequestBurst: v.DEVICE_REQUEST_BURST,
    deviceRequestsPerSecond: v.DEVICE_REQUESTS_PER_SECOND,
    maxWaiting: 500,
    waitMs: 4_000,
    lostSessions: { intervalMs: 5_000, maxGapMs: 15_000 },
    monotonicNow: () => performance.now(),
    minClientVersion: '0.0.0',
  };
}
