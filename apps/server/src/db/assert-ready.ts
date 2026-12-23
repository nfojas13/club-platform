import { defaultMigrationsDir } from './constants.js';
import { queryableOf, type Database } from './database.js';
import { loadMigrationFiles } from './migrations/files.js';
import { assertReadyForService } from './startup-check.js';

/**
 * The start-up check of the API and the worker, for server commands: the role is not a powerful one
 * and the database is fully migrated. Throws `DatabaseStartupError`.
 */
export async function assertDatabaseReady(database: Database): Promise<void> {
  await assertReadyForService(
    queryableOf(database),
    await loadMigrationFiles(defaultMigrationsDir()),
  );
}
