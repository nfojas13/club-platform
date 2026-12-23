import { z } from 'zod';
import { ConfigError, integer, optional, parseEnv, required } from '../../common/config/config.js';
import { Secret } from '../../common/secret.js';
import { resolveSettings, type SessionSettingsInput } from '../sessions/index.js';
import { parseTrustProxy, type TrustProxy } from './trust-proxy.js';
import type { Argon2Params } from './password-hasher.js';
import type { ThrottleConfig } from './throttle.js';

/**
 * A signing or HMAC key: 43 or more characters of base64 or base64url (256 bits), with enough
 * variety, and no placeholder words. Make one with `openssl rand -base64 48`. Messages are fixed
 * texts: a message must never repeat the value.
 */
const KEY_MESSAGE =
  'must be a random key of 43 or more base64 characters, for example from: openssl rand -base64 48';
const strongKey = z
  .string({ error: KEY_MESSAGE })
  .regex(/^[A-Za-z0-9+/_-]{43,512}={0,2}$/, { error: KEY_MESSAGE })
  .refine((v) => !patterned(v), { error: KEY_MESSAGE })
  .refine((v) => new Set(v).size >= 16 && !/change|example|placeholder|secret|password/i.test(v), {
    error: KEY_MESSAGE,
  })
  .transform((v) => new Secret(v));

/** A repeating block (an alphabet run written twice) or a long ascending run is not random. */
function patterned(value: string): boolean {
  for (let period = 1; period <= 32; period++) {
    let same = true;
    for (let i = period; i < value.length && same; i++) same = value[i] === value[i % period];
    if (same) return true;
  }
  let run = 1;
  for (let i = 1; i < value.length; i++) {
    run = value.charCodeAt(i) === value.charCodeAt(i - 1) + 1 ? run + 1 : 1;
    if (run >= 8) return true;
  }
  return false;
}

const flag = (name: string) =>
  optional(
    z
      .enum(['true', 'false'], { error: `${name}: must be true or false` })
      .transform((v) => v === 'true'),
    'true',
  );

/** The Argon2id cost; also read alone by the server commands that set a password. */
const argon2Shape = {
  AUTH_ARGON2_MEMORY_KIB: optional(
    integer(19_456, 1_048_576, 'must be a whole number from 19456 to 1048576'),
    '65536',
  ),
  AUTH_ARGON2_TIME_COST: optional(integer(2, 10, 'must be a whole number from 2 to 10'), '3'),
  AUTH_ARGON2_PARALLELISM: optional(integer(1, 8, 'must be a whole number from 1 to 8'), '1'),
};

export function loadArgon2Params(env: Readonly<Record<string, string | undefined>>): Argon2Params {
  const v = parseEnv(z.object(argon2Shape), env);
  return {
    memoryKib: v.AUTH_ARGON2_MEMORY_KIB,
    timeCost: v.AUTH_ARGON2_TIME_COST,
    parallelism: v.AUTH_ARGON2_PARALLELISM,
  };
}

const envSchema = z.object({
  NODE_ENV: optional(z.enum(['development', 'test', 'production']), 'development'),
  // Where the client address comes from; see trust-proxy.ts. Unset is refused in production.
  TRUST_PROXY: z.string().optional(),
  AUTH_LOGIN_IP_MAX_IN_FLIGHT: optional(
    integer(1, 100, 'must be a whole number from 1 to 100'),
    '4',
  ),
  AUTH_LOGIN_MAX_DELAYED: optional(
    integer(0, 100_000, 'must be a whole number from 0 to 100000'),
    '1000',
  ),
  AUTH_LOGIN_IP_MAX_DELAYED: optional(integer(0, 100, 'must be a whole number from 0 to 100'), '2'),
  AUTH_LOGIN_AUDIT_MAX_FAILURES: optional(
    integer(0, 1000, 'must be a whole number from 0 to 1000'),
    '5',
  ),
  AUTH_LOGIN_IP_REFUSE_MULTIPLIER: optional(
    integer(2, 1000, 'must be a whole number from 2 to 1000'),
    '5',
  ),
  AUTH_MAX_SESSIONS_PER_OPERATOR: optional(
    integer(1, 1000, 'must be a whole number from 1 to 1000'),
    '20',
  ),
  AUTH_JWT_SIGNING_KEY: required(strongKey),
  AUTH_JWT_KEY_ID: optional(
    z.string().regex(/^[A-Za-z0-9._-]{1,32}$/, { error: 'must be 1 to 32 letters, digits, . _ -' }),
    'k1',
  ),
  // Keys the usernames in login_attempts (HMAC-SHA-256), so a leaked table does not list names.
  AUTH_IDENTIFIER_HMAC_KEY: required(strongKey),
  AUTH_ACCESS_TOKEN_TTL_SECONDS: optional(
    integer(60, 3600, 'must be a whole number from 60 to 3600'),
    '900',
  ),

  // Refresh tokens and sessions (P1-15, ADR 0017). Origins that may call the cookie routes, as a
  // comma-separated list of exact origins. Empty: the web refresh and logout cookie routes refuse
  // every request (fail closed), and the server says so at start-up.
  AUTH_ALLOWED_ORIGINS: optional(z.string().max(2000), ''),
  // A lost response may be retried once with the replaced token within this window. 0 = off, max 30.
  AUTH_REFRESH_GRACE_WEB_SECONDS: optional(
    integer(0, 30, 'must be a whole number from 0 to 30'),
    '5',
  ),
  AUTH_REFRESH_GRACE_MOBILE_SECONDS: optional(
    integer(0, 30, 'must be a whole number from 0 to 30'),
    '10',
  ),
  // A session family rotates its refresh token at most once per this many seconds (429 otherwise).
  AUTH_REFRESH_MIN_ROTATION_SECONDS: optional(
    integer(0, 3600, 'must be a whole number from 0 to 3600'),
    '5',
  ),

  ...argon2Shape,
  // Argon2id runs at once, and callers allowed to wait for a turn. libuv has 4 threads by default.
  AUTH_HASH_CONCURRENCY: optional(integer(1, 16, 'must be a whole number from 1 to 16'), '2'),
  AUTH_HASH_QUEUE_MAX: optional(integer(0, 1000, 'must be a whole number from 0 to 1000'), '32'),
  AUTH_REHASH_ON_LOGIN: flag('AUTH_REHASH_ON_LOGIN'),

  AUTH_LOGIN_PAIR_MAX_FAILURES: optional(
    integer(1, 100, 'must be a whole number from 1 to 100'),
    '5',
  ),
  AUTH_LOGIN_PAIR_WINDOW_SECONDS: optional(
    integer(60, 86_400, 'must be a whole number from 60 to 86400'),
    '900',
  ),
  AUTH_LOGIN_PAIR_BASE_WAIT_SECONDS: optional(
    integer(1, 3600, 'must be a whole number from 1 to 3600'),
    '30',
  ),
  AUTH_LOGIN_PAIR_MAX_WAIT_SECONDS: optional(
    integer(1, 86_400, 'must be a whole number from 1 to 86400'),
    '900',
  ),
  AUTH_LOGIN_USER_MAX_FAILURES: optional(
    integer(1, 100_000, 'must be a whole number from 1 to 100000'),
    '50',
  ),
  AUTH_LOGIN_USER_WINDOW_SECONDS: optional(
    integer(60, 86_400, 'must be a whole number from 60 to 86400'),
    '3600',
  ),
  AUTH_LOGIN_IP_MAX_FAILURES: optional(
    integer(1, 1_000_000, 'must be a whole number from 1 to 1000000'),
    '200',
  ),
  AUTH_LOGIN_IP_WINDOW_SECONDS: optional(
    integer(60, 86_400, 'must be a whole number from 60 to 86400'),
    '900',
  ),
  AUTH_LOGIN_DELAY_MS: optional(
    integer(0, 30_000, 'must be a whole number from 0 to 30000'),
    '5000',
  ),
});

export interface AuthConfig {
  readonly jwtKey: Secret;
  readonly jwtKeyId: string;
  readonly identifierKey: Secret;
  readonly accessTokenTtlSeconds: number;
  readonly argon2: Argon2Params;
  readonly hashConcurrency: number;
  readonly hashQueueMax: number;
  readonly rehashOnLogin: boolean;
  readonly throttle: ThrottleConfig;
  readonly trustProxy: TrustProxy;
  /** Login requests of one client address in progress at once, before the hash queue. */
  readonly ipMaxInFlight: number;
  /** Requests allowed to sleep in a delay band at once, over all clients. */
  readonly maxDelayed: number;
  /** Requests of one client key allowed to sleep at once. */
  readonly ipMaxDelayed: number;
  /** Failed logins of one operator audited per window; the rest stay in login_attempts. */
  readonly auditMaxFailures: number;
  readonly maxSessionsPerOperator: number;
  /** Lifetimes, grace, rotation interval and cookie origins of the sessions module. */
  readonly sessions: SessionSettingsInput;
}

/** Issues the same ConfigError as the rest of the start-up: names the variable, never the value. */
export function loadAuthConfig(env: Readonly<Record<string, string | undefined>>): AuthConfig {
  const v = parseEnv(envSchema, env);
  const problems: string[] = [];
  if (v.AUTH_JWT_SIGNING_KEY.reveal() === v.AUTH_IDENTIFIER_HMAC_KEY.reveal()) {
    problems.push('AUTH_IDENTIFIER_HMAC_KEY: must differ from AUTH_JWT_SIGNING_KEY');
  }
  if (v.AUTH_LOGIN_PAIR_MAX_WAIT_SECONDS < v.AUTH_LOGIN_PAIR_BASE_WAIT_SECONDS) {
    problems.push('AUTH_LOGIN_PAIR_MAX_WAIT_SECONDS: must not be less than the base wait');
  }
  // A wait longer than the window would let the failures expire while the pair is still refused.
  if (v.AUTH_LOGIN_PAIR_WINDOW_SECONDS < v.AUTH_LOGIN_PAIR_MAX_WAIT_SECONDS) {
    problems.push('AUTH_LOGIN_PAIR_WINDOW_SECONDS: must not be less than the longest wait');
  }
  const proxy = parseTrustProxy(env.TRUST_PROXY);
  if (!proxy.ok) problems.push(`TRUST_PROXY: ${proxy.problem}`);
  else if (v.NODE_ENV === 'production' && (env.TRUST_PROXY ?? '').trim() === '') {
    problems.push('TRUST_PROXY: must be set in production (false, a hop count or proxy addresses)');
  }
  const allowedOrigins = v.AUTH_ALLOWED_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter((o) => o !== '');
  const sessions: SessionSettingsInput = {
    allowedOrigins,
    graceSeconds: {
      manager_web: v.AUTH_REFRESH_GRACE_WEB_SECONDS,
      manager_mobile: v.AUTH_REFRESH_GRACE_MOBILE_SECONDS,
    },
    minRotationSeconds: v.AUTH_REFRESH_MIN_ROTATION_SECONDS,
  };
  try {
    resolveSettings(sessions);
  } catch {
    // The module's own message could repeat a value; the variable name is enough.
    problems.push(
      'AUTH_ALLOWED_ORIGINS: must list exact http(s) origins, such as https://manager.example.com',
    );
  }
  if (problems.length > 0) {
    throw new ConfigError(problems);
  }
  return {
    jwtKey: v.AUTH_JWT_SIGNING_KEY,
    jwtKeyId: v.AUTH_JWT_KEY_ID,
    identifierKey: v.AUTH_IDENTIFIER_HMAC_KEY,
    accessTokenTtlSeconds: v.AUTH_ACCESS_TOKEN_TTL_SECONDS,
    argon2: {
      memoryKib: v.AUTH_ARGON2_MEMORY_KIB,
      timeCost: v.AUTH_ARGON2_TIME_COST,
      parallelism: v.AUTH_ARGON2_PARALLELISM,
    },
    hashConcurrency: v.AUTH_HASH_CONCURRENCY,
    hashQueueMax: v.AUTH_HASH_QUEUE_MAX,
    rehashOnLogin: v.AUTH_REHASH_ON_LOGIN,
    trustProxy: proxy.ok ? proxy.value : false,
    ipMaxInFlight: v.AUTH_LOGIN_IP_MAX_IN_FLIGHT,
    maxDelayed: v.AUTH_LOGIN_MAX_DELAYED,
    ipMaxDelayed: v.AUTH_LOGIN_IP_MAX_DELAYED,
    auditMaxFailures: v.AUTH_LOGIN_AUDIT_MAX_FAILURES,
    maxSessionsPerOperator: v.AUTH_MAX_SESSIONS_PER_OPERATOR,
    sessions,
    throttle: {
      pairMaxFailures: v.AUTH_LOGIN_PAIR_MAX_FAILURES,
      pairWindowSeconds: v.AUTH_LOGIN_PAIR_WINDOW_SECONDS,
      pairBaseWaitSeconds: v.AUTH_LOGIN_PAIR_BASE_WAIT_SECONDS,
      pairMaxWaitSeconds: v.AUTH_LOGIN_PAIR_MAX_WAIT_SECONDS,
      userMaxFailures: v.AUTH_LOGIN_USER_MAX_FAILURES,
      userWindowSeconds: v.AUTH_LOGIN_USER_WINDOW_SECONDS,
      ipMaxFailures: v.AUTH_LOGIN_IP_MAX_FAILURES,
      ipWindowSeconds: v.AUTH_LOGIN_IP_WINDOW_SECONDS,
      ipRefuseFailures: v.AUTH_LOGIN_IP_MAX_FAILURES * v.AUTH_LOGIN_IP_REFUSE_MULTIPLIER,
      delayMs: v.AUTH_LOGIN_DELAY_MS,
    },
  };
}
