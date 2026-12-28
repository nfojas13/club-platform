import { runLanHelper } from './lan-helper/run.js';

try {
  await runLanHelper({ env: process.env, proc: process });
} catch (err) {
  const message = err instanceof Error ? err.message : 'unknown error';
  process.stderr.write(`lan helper failed to start: ${message}\n`);
  process.exit(1);
}
