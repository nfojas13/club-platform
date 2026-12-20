import { z } from 'zod';
import { Secret } from '../secret.js';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const absent = (v: unknown): boolean => v === undefined || v === '';

/** An environment value that is optional: an empty string counts as not set. */
const optional = <T extends z.ZodType>(schema: T, fallback: z.input<T>) =>
  z.preprocess((v) => (absent(v) ? fallback : v), schema);

/** A required value. Every message here is a fixed text: a message must never repeat the value. */
const required = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (absent(v) ? undefined : v), schema);

const integer = (min: number, max: number, message: string) =>
  z
    .string({ error: message })
    .regex(/^\d{1,10}$/, { error: message })
    .transform(Number)
    .refine((n) => n >= min && n <= max, { error: message });

const connectionUrl = (protocols: readonly string[], message: string) =>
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
});

export interface AppConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly shutdownTimeoutMs: number;
  /** After a stop signal the API reports not ready for this long before it closes, so that the proxy stops sending requests. */
  readonly shutdownGraceMs: number;
  /** Not used until P1-07. The value is wrapped so that it cannot be logged by accident. */
  readonly databaseUrl: Secret;
  /** Not used until a later task. Wrapped like `databaseUrl`. */
  readonly redisUrl: Secret;
}

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Reads and checks the environment. On failure it throws a ConfigError that names each variable
 * and what is wrong with it, and never contains a value.
 */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): AppConfig {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const name = String(issue.path[0] ?? 'environment');
      // Only fixed texts are used. zod's own messages can name the received value.
      const missing = issue.code === 'invalid_type' && absent(env[name]);
      return `${name}: ${missing ? 'is required but not set' : issue.message}`;
    });
    throw new ConfigError(problems);
  }
  const v = result.data;
  // The grace period is part of the timeout, so it must be shorter. A default always is.
  const graceMs = v.SHUTDOWN_GRACE_MS ?? Math.min(1000, Math.floor(v.SHUTDOWN_TIMEOUT_MS / 2));
  if (graceMs >= v.SHUTDOWN_TIMEOUT_MS) {
    throw new ConfigError(['SHUTDOWN_GRACE_MS: must be less than SHUTDOWN_TIMEOUT_MS']);
  }
  return {
    nodeEnv: v.NODE_ENV,
    host: v.HOST,
    port: v.API_PORT,
    logLevel: v.LOG_LEVEL,
    shutdownTimeoutMs: v.SHUTDOWN_TIMEOUT_MS,
    shutdownGraceMs: graceMs,
    databaseUrl: v.DATABASE_URL,
    redisUrl: v.REDIS_URL,
  };
}
