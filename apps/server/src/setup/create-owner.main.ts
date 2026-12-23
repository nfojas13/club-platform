import { createOwnerCommand } from './commands.js';

/** `pnpm db:create-owner`. */
process.exitCode = await createOwnerCommand(process.argv.slice(2), process.env, {
  input: process.stdin,
  output: process.stdout,
  errors: process.stderr,
});
