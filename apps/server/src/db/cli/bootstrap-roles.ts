import { ConfigError } from '../../common/config/config.js';
import { redactString } from '../../common/logging/redact.js';
import { loadBootstrapConfig } from '../config.js';
import { bootstrapRoles } from '../roles/bootstrap.js';

/** `pnpm db:bootstrap-roles`. Run it as often as you like; it needs the superuser password. */
try {
  const config = loadBootstrapConfig(process.env);
  await bootstrapRoles(config);
  process.stdout.write(
    `roles ready in database ${config.database}: ${config.migrator.role} (migrations) and ${config.app.role} (application)\n`,
  );
} catch (err) {
  const message =
    err instanceof ConfigError
      ? err.message
      : err instanceof Error
        ? `${err.name}: ${redactString(err.message)}`
        : 'unknown error';
  process.stderr.write(`role set-up failed: ${redactString(message)}\n`);
  process.exitCode = 1;
}
