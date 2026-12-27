import { z } from 'zod';
import { checkUrl } from './connection-url.js';
import { Secret } from '../secret.js';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const absent = (v: unknown): boolean => v === undefined || v === '';

/** An environment value that is optional: an empty string counts as not set. */
export const optional = <T extends z.ZodType>(schema: T, fallback: z.input<T>) =>
  z.preprocess((v) => (absent(v) ? fallback : v), schema);

/** A required value. Every message here is a fixed text: a message must never repeat the value. */
export const required = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (absent(v) ? undefined : v), schema);

export const integer = (min: number, max: number, message: string) =>
  z
    .string({ error: message })
    .regex(/^\d{1,10}$/, { error: message })
    .transform(Number)
    .refine((n) => n >= min && n <= max, { error: message });

export const connectionUrl = (protocols: readonly string[], message: string) =>
  z
    .string({ error: message })
    .refine(
      (value) => {
        try {
          return protocols.includes(new URL(value).protocol);
        } catch {
          return false;
        }
      },
      { error: message },
    )
    .transform((value) => new Secret(value));

/** Placeholder of .env.example. It is refused in production. */
export const EXAMPLE_IDEMPOTENCY_HMAC_KEY =
  'ZGV2LW9ubHktZmFrZS1rZXktZG8tbm90LXVzZS1pbi1wcm9kdWN0aW9uLTEyMzQ1Njc4OQ==';

/** At least 32 bytes after base64 decoding, and not a run of one repeated byte pattern. */
const hmacKey = z
  .string({ error: 'must be base64 text of at least 32 random bytes' })
  .regex(/^[A-Za-z0-9+/]{43,}={0,2}$/, { error: 'must be base64 text of at least 32 random bytes' })
  .refine(
    (v) => {
      const bytes = Buffer.from(v, 'base64');
      return bytes.length >= 32 && new Set(bytes).size >= 8;
    },
    { error: 'must be base64 text of at least 32 random bytes' },
  )
  .transform((v) => new Secret(v));

/** The environment variables the server reads. Anything else in the environment is ignored. */
const envSchema = z.object({
  NODE_ENV: optional(
    z.enum(['development', 'test', 'production'], {
      error: 'must be development, test or production',
    }),
    'development',
  ),
  // 127.0.0.1 and not "localhost": Node may resolve localhost to IPv6 only, which the local
  // proxy cannot reach (infra/compose/README.md).
  HOST: optional(
    z.string().regex(/^[A-Za-z0-9.:_-]{1,253}$/, { error: 'must be a host name or an IP address' }),
    '127.0.0.1',
  ),
  API_PORT: optional(integer(1, 65535, 'must be a whole number from 1 to 65535'), '3000'),
  // The internal listener: health and metrics (ADR 0017). The reverse proxy must not forward it.
  INTERNAL_HOST: optional(
    z.string().regex(/^[A-Za-z0-9.:_-]{1,253}$/, { error: 'must be a host name or an IP address' }),
    '127.0.0.1',
  ),
  INTERNAL_PORT: optional(integer(1, 65535, 'must be a whole number from 1 to 65535'), '3001'),
  LOG_LEVEL: optional(
    z.enum(LOG_LEVELS, { error: `must be one of: ${LOG_LEVELS.join(', ')}` }),
    'info',
  ),
  SHUTDOWN_TIMEOUT_MS: optional(
    integer(1000, 120_000, 'must be a whole number from 1000 to 120000'),
    '10000',
  ),
  // Left out means: 1000, or half of SHUTDOWN_TIMEOUT_MS if that is smaller (see loadConfig).
  SHUTDOWN_GRACE_MS: z.preprocess(
    (v) => (absent(v) ? undefined : v),
    integer(0, 30_000, 'must be a whole number from 0 to 30000').optional(),
  ),
  DATABASE_URL: required(
    connectionUrl(['postgres:', 'postgresql:'], 'must be a postgres:// or postgresql:// URL'),
  ),
  REDIS_URL: required(connectionUrl(['redis:', 'rediss:'], 'must be a redis:// or rediss:// URL')),
  DB_POOL_MAX: optional(integer(1, 100, 'must be a whole number from 1 to 100'), '10'),
  DB_IDLE_TIMEOUT_MS: optional(
    integer(1000, 600_000, 'must be a whole number from 1000 to 600000'),
    '30000',
  ),
  DB_CONNECT_TIMEOUT_MS: optional(
    integer(100, 60_000, 'must be a whole number from 100 to 60000'),
    '5000',
  ),
  DB_STATEMENT_TIMEOUT_MS: optional(
    integer(100, 600_000, 'must be a whole number from 100 to 600000'),
    '30000',
  ),
  // PostgreSQL ends a statement that waits longer than this for a lock, and a transaction that sits idle longer than the second one.
  DB_LOCK_TIMEOUT_MS: optional(
    integer(100, 60_000, 'must be a whole number from 100 to 60000'),
    '5000',
  ),
  DB_IDLE_IN_TX_TIMEOUT_MS: optional(
    integer(1000, 600_000, 'must be a whole number from 1000 to 600000'),
    '10000',
  ),
  // Longest a transaction may take in all, with retries and waits (checked between attempts).
  DB_TX_BUDGET_MS: optional(
    integer(1000, 300_000, 'must be a whole number from 1000 to 300000'),
    '30000',
  ),
  // Whole transaction runs, so 1 means "never retry".
  DB_TX_MAX_ATTEMPTS: optional(integer(1, 10, 'must be a whole number from 1 to 10'), '4'),
  // Key of the idempotency request hash (HMAC-SHA-256). Required in production; see loadConfig.
  IDEMPOTENCY_HMAC_KEY: z.preprocess((v) => (absent(v) ? undefined : v), hmacKey.optional()),
});

/** Pool and transaction settings of the application's database connection. */
export interface DatabaseSettings {
  readonly poolMax: number;
  readonly idleTimeoutMs: number;
  readonly connectionTimeoutMs: number;
  /** PostgreSQL cancels a statement that runs longer than this. */
  readonly statementTimeoutMs: number;
  readonly lockTimeoutMs: number;
  readonly idleInTransactionTimeoutMs: number;
  /** Default wall-clock budget of withTransaction, retries included. */
  readonly transactionBudgetMs: number;
  /** How often a transaction runs at most when it meets a deadlock or a serialization failure. */
  readonly transactionMaxAttempts: number;
}

export interface AppConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly host: string;
  readonly port: number;
  /** Where health and metrics are served; never the public API port. */
  readonly internalHost: string;
  readonly internalPort: number;
  readonly logLevel: LogLevel;
  readonly shutdownTimeoutMs: number;
  /** After a stop signal the API reports not ready for this long before it closes, so that the proxy stops sending requests. */
  readonly shutdownGraceMs: number;
  /** The application role, which cannot change the schema. Wrapped so that it cannot be logged by accident. */
  readonly databaseUrl: Secret;
  readonly database: DatabaseSettings;
  /** Not used until a later task. Wrapped like `databaseUrl`. */
  readonly redisUrl: Secret;
  /** HMAC key of the idempotency request hash. Absent only outside production. Never log it. */
  readonly idempotencyHmacKey: Secret | undefined;
}

/** Credentials of the superuser and the migration role. Only the `pnpm db:*` commands may see them. */
export const ADMIN_VARIABLES = [
  'POSTGRES_SUPERUSER',
  'POSTGRES_SUPERUSER_PASSWORD',
  'MIGRATION_DATABASE_URL',
  // The migration password on its own, as the production env file names it (infra/production).
  'MIGRATOR_DB_PASSWORD',
] as const;

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Checks `env` against `schema`. On failure it throws a ConfigError that names each variable and
 * what is wrong with it, and never contains a value.
 */
export function parseEnv<T extends z.ZodType>(
  schema: T,
  env: Readonly<Record<string, string | undefined>>,
): z.output<T> {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const name = String(issue.path[0] ?? 'environment');
      // Only fixed texts are used. zod's own messages can name the received value.
      const missing = issue.code === 'invalid_type' && absent(env[name]);
      return `${name}: ${missing ? 'is required but not set' : issue.message}`;
    });
    throw new ConfigError(problems);
  }
  return result.data;
}

/**
 * Reads and checks the environment. On failure it throws a ConfigError that names each variable
 * and what is wrong with it, and never contains a value.
 */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): AppConfig {
  const v = parseEnv(envSchema, env);
  const production = v.NODE_ENV === 'production';
  const problems = checkUrl('DATABASE_URL', v.DATABASE_URL, production).problems;
  if (production) {
    // The running server must not be able to reach the credentials that change the schema.
    for (const name of ADMIN_VARIABLES) {
      if (!absent(env[name]))
        problems.push(`${name}: must not be set for the API or the worker in production`);
    }
  }
  if (production) {
    if (v.IDEMPOTENCY_HMAC_KEY === undefined) {
      problems.push('IDEMPOTENCY_HMAC_KEY: is required but not set');
    } else {
      // Compare the decoded bytes: padding, or a missing one, does not make another key.
      const bytes = Buffer.from(v.IDEMPOTENCY_HMAC_KEY.reveal(), 'base64');
      if (bytes.equals(Buffer.from(EXAMPLE_IDEMPOTENCY_HMAC_KEY, 'base64'))) {
        problems.push('IDEMPOTENCY_HMAC_KEY: must not be the example value');
      } else if (bytes.every((b) => b >= 0x20 && b <= 0x7e)) {
        problems.push('IDEMPOTENCY_HMAC_KEY: must be random bytes, not text');
      }
    }
  }
  if (v.INTERNAL_PORT === v.API_PORT) problems.push('INTERNAL_PORT: must differ from API_PORT');
  if (problems.length > 0) throw new ConfigError(problems);
  // The grace period is part of the timeout, so it must be shorter. A default always is.
  const graceMs = v.SHUTDOWN_GRACE_MS ?? Math.min(1000, Math.floor(v.SHUTDOWN_TIMEOUT_MS / 2));
  if (graceMs >= v.SHUTDOWN_TIMEOUT_MS) {
    throw new ConfigError(['SHUTDOWN_GRACE_MS: must be less than SHUTDOWN_TIMEOUT_MS']);
  }
  return {
    nodeEnv: v.NODE_ENV,
    host: v.HOST,
    port: v.API_PORT,
    internalHost: v.INTERNAL_HOST,
    internalPort: v.INTERNAL_PORT,
    logLevel: v.LOG_LEVEL,
    shutdownTimeoutMs: v.SHUTDOWN_TIMEOUT_MS,
    shutdownGraceMs: graceMs,
    databaseUrl: v.DATABASE_URL,
    database: {
      poolMax: v.DB_POOL_MAX,
      idleTimeoutMs: v.DB_IDLE_TIMEOUT_MS,
      connectionTimeoutMs: v.DB_CONNECT_TIMEOUT_MS,
      statementTimeoutMs: v.DB_STATEMENT_TIMEOUT_MS,
      lockTimeoutMs: v.DB_LOCK_TIMEOUT_MS,
      idleInTransactionTimeoutMs: v.DB_IDLE_IN_TX_TIMEOUT_MS,
      transactionBudgetMs: v.DB_TX_BUDGET_MS,
      transactionMaxAttempts: v.DB_TX_MAX_ATTEMPTS,
    },
    redisUrl: v.REDIS_URL,
    idempotencyHmacKey: v.IDEMPOTENCY_HMAC_KEY,
  };
}
