import { Client } from 'pg';
import { ConfigError } from '../../common/config/config.js';
import { parsePostgresUrl, pgConnection } from '../../common/config/connection-url.js';
import { redactString } from '../../common/logging/redact.js';
import { loadMigrationConfig } from '../config.js';
import { checkSchema } from '../schema/compare.js';

/**
 * `pnpm db:check`: compares the migrated database with the Drizzle schema (`src/db/schema`) and
 * exits 1 when they differ. Run `pnpm db:migrate` first. CI runs both on a fresh database.
 * Read-only; prints table and column names, never a connection string or a value.
 */
try {
  const config = loadMigrationConfig(process.env);
  const client = new Client({
    application_name: 'club-db-check',
    ...pgConnection(parsePostgresUrl(config.migrationUrl)),
    statement_timeout: 60_000,
  });
  await client.connect();
  try {
    const problems = await checkSchema(client);
    if (problems.length > 0) {
      process.stderr.write(
        `database and Drizzle schema differ:\n${problems.map((p) => `  ${p}`).join('\n')}\n`,
      );
      process.exitCode = 1;
    } else {
      process.stdout.write('database matches the Drizzle schema\n');
    }
  } finally {
    await client.end().catch(() => undefined);
  }
} catch (err) {
  const message =
    err instanceof ConfigError
      ? err.message
      : err instanceof Error
        ? `${err.name}: ${redactString(err.message)}`
        : 'unknown error';
  process.stderr.write(`schema check failed: ${redactString(message)}\n`);
  process.exitCode = 1;
}
