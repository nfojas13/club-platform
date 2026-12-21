import { ConfigError } from '../../common/config/config.js';
import { redactString } from '../../common/logging/redact.js';
import { defaultMigrationsDir } from '../constants.js';
import { loadMigrationConfig } from '../config.js';
import { MigrationError } from '../errors.js';
import { migrate } from '../migrations/runner.js';

/** `pnpm db:migrate`. Prints what it does; never prints a connection string or a password. */
try {
  const config = loadMigrationConfig(process.env);
  const result = await migrate({
    url: config.migrationUrl,
    dir: defaultMigrationsDir(),
    appRole: config.appRole,
    lockTimeoutMs: config.lockTimeoutMs,
    log: (line) => process.stdout.write(`${line}\n`),
  });
  process.stdout.write(
    result.applied.length === 0
      ? `database is up to date (${result.alreadyApplied} migrations applied)\n`
      : `done: ${result.applied.length} applied, ${result.alreadyApplied} were already applied\n`,
  );
} catch (err) {
  const message =
    err instanceof ConfigError || err instanceof MigrationError
      ? err.message
      : err instanceof Error
        ? `${err.name}: ${redactString(err.message)}`
        : 'unknown error';
  process.stderr.write(`migration refused: ${redactString(message)}\n`);
  process.exitCode = 1;
}
