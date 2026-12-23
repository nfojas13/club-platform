import { seedCommand } from './commands.js';

/** `pnpm db:seed`. */
process.exitCode = await seedCommand(process.argv.slice(2), process.env, {
  input: process.stdin,
  output: process.stdout,
  errors: process.stderr,
});
