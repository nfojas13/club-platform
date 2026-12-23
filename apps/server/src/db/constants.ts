import { fileURLToPath } from 'node:url';

/** The table that records applied migrations. */
export const MIGRATIONS_TABLE = 'schema_migrations';

/**
 * Key of the advisory lock that makes two role set-ups wait for each other. Migration runners
 * lock the migrations table instead, which only the migration role can do.
 */
export const ROLES_LOCK_KEY = '7201002';

/** `apps/server/migrations`, from `src/db` and from `dist/db` alike. */
export function defaultMigrationsDir(): string {
  return fileURLToPath(new URL('../../migrations', import.meta.url));
}

/**
 * The schema of pg-boss. Role set-up creates it (empty, owned by the migration role), migration
 * 0007 fills it, the start-up check and the job queue use it. A name, never user input; a test
 * keeps the migration file in step with this constant.
 */
export const JOB_SCHEMA = 'pgboss';
