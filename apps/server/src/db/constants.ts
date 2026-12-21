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
