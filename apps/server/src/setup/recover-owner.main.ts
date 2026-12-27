import { recoverOwnerCommand } from './commands.js';

/** `pnpm db:recover-owner`. */
process.exitCode = await recoverOwnerCommand(process.argv.slice(2), process.env, {
  input: process.stdin,
  output: process.stdout,
  errors: process.stderr,
});
