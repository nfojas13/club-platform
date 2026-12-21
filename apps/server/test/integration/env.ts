import { randomBytes } from 'node:crypto';

/**
 * Loads the repository's `.env` and `.env.admin` (when they exist) into the process, like the
 * `pnpm db:*` commands do. The superuser password is in the second one.
 */
export function loadDotEnv(): void {
  for (const name of ['.env', '.env.admin']) {
    try {
      process.loadEnvFile(new URL(`../../../../${name}`, import.meta.url));
    } catch {
      // No such file: the variables may come from the environment itself.
    }
  }
}

export interface ServerTarget {
  readonly host: string;
  readonly port: number;
  readonly superuser: string;
  readonly superuserPassword: string;
}

export function serverTarget(): ServerTarget {
  loadDotEnv();
  const superuserPassword = process.env.POSTGRES_SUPERUSER_PASSWORD;
  if (superuserPassword === undefined || superuserPassword === '') {
    throw new Error(
      'Integration tests need POSTGRES_SUPERUSER_PASSWORD (in .env.admin or the environment) to create their own throwaway databases. They are never skipped.',
    );
  }
  const host = process.env.POSTGRES_HOST ?? '127.0.0.1';
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    // The tests create and drop databases and roles. Never do that on a server that is not this machine's.
    throw new Error(
      'Integration tests only run against a PostgreSQL on this machine (POSTGRES_HOST)',
    );
  }
  return {
    host,
    port: Number(process.env.POSTGRES_PORT ?? '5432'),
    superuser: process.env.POSTGRES_SUPERUSER ?? 'postgres',
    superuserPassword,
  };
}

/** Names of this run's databases and roles all start with it, so that cleanup finds them. */
export function runId(): string {
  const given = process.env.CLUB_IT_RUN_ID;
  if (given === undefined) {
    process.env.CLUB_IT_RUN_ID = randomBytes(4).toString('hex');
  } else if (!/^[0-9a-f]{8}$/.test(given)) {
    // The id ends up in names that teardown drops: only eight hex digits are safe.
    throw new Error('CLUB_IT_RUN_ID must be 8 hex digits (or not set)');
  }
  return process.env.CLUB_IT_RUN_ID as string;
}
