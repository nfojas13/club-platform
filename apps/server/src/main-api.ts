import { runApi } from './bootstrap/run.js';
import { redactString } from './common/logging/redact.js';

try {
  await runApi({ env: process.env, proc: process, withDatabase: true, withAuth: true });
} catch (err) {
  // The logger may not exist yet. Credentials in the message, such as a connection string, are masked.
  const message =
    err instanceof Error ? `${err.name}: ${redactString(err.message)}` : 'unknown error';
  process.stderr.write(`api failed to start: ${message}\n`);
  process.exit(1);
}
