import { ConfigError } from '../common/config/config.js';
import { redactString } from '../common/logging/redact.js';
import { DatabaseStartupError } from '../db/index.js';
import { loadAuthConfig } from '../modules/auth/index.js';
import { openSetupContext, SetupRefusedError, type Env, type SetupContext } from './context.js';
import { askAndCreateOwner } from './create-owner.js';
import { createPrompter, type Prompter } from './prompter.js';
import { askAndRecoverOwner } from './recover-owner.js';
import { assertSeedAllowed, confirmSeedTarget, seedDemo } from './seed.js';

export interface CommandIo {
  readonly input: NodeJS.ReadableStream & { readonly isTTY?: boolean };
  readonly output: NodeJS.WritableStream & { readonly isTTY?: boolean };
  readonly errors: NodeJS.WritableStream;
}

/** Runs a command and turns a failure into one line on standard error and exit code 1. */
async function run(name: string, io: CommandIo, command: () => Promise<void>): Promise<number> {
  try {
    await command();
    return 0;
  } catch (err) {
    const message =
      err instanceof SetupRefusedError ||
      err instanceof ConfigError ||
      err instanceof DatabaseStartupError
        ? err.message
        : err instanceof Error
          ? `${err.name}: ${err.message}`
          : 'unknown error';
    io.errors.write(`${name} failed: ${redactString(message)}\n`);
    return 1;
  }
}

async function withContext(env: Env, work: (context: SetupContext) => Promise<void>) {
  const context = await openSetupContext(env);
  try {
    await work(context);
  } finally {
    await context.database.close();
  }
}

/** No argument is accepted, so that nobody is tempted to put a password on the command line. */
function refuseArguments(args: readonly string[]): void {
  if (args.length > 0) {
    throw new SetupRefusedError(
      'This command takes no arguments. Never put a password on a command line.',
    );
  }
}

/** Questions are asked, and passwords shown, on a real terminal only: never a pipe or a file. */
function requireTerminal(io: CommandIo): void {
  if (io.input.isTTY !== true || io.output.isTTY !== true) {
    throw new SetupRefusedError(
      'Run this in an interactive terminal (no pipe, no redirected output). In Git Bash, use ' +
        'PowerShell or Windows Terminal instead.',
    );
  }
}

async function withPrompter(io: CommandIo, work: (prompter: Prompter) => Promise<void>) {
  const prompter = createPrompter(io.input, io.output);
  try {
    await work(prompter);
  } finally {
    prompter.close();
  }
}

export function createOwnerCommand(
  args: readonly string[],
  env: Env,
  io: CommandIo,
): Promise<number> {
  return run('create-owner', io, async () => {
    refuseArguments(args);
    requireTerminal(io);
    const say = (line: string) => io.output.write(`${line}\n`);
    await withContext(env, (context) =>
      withPrompter(io, (prompter) => askAndCreateOwner(context, prompter, say)),
    );
  });
}

export function recoverOwnerCommand(
  args: readonly string[],
  env: Env,
  io: CommandIo,
): Promise<number> {
  return run('recover-owner', io, async () => {
    refuseArguments(args);
    requireTerminal(io);
    const say = (line: string) => io.output.write(`${line}\n`);
    await withContext(env, async (context) => {
      // The key of the API: with another one the sign-in lock would not be found, and stay.
      const identifierKey = loadAuthConfig(env).identifierKey;
      await withPrompter(io, (prompter) =>
        askAndRecoverOwner(context, identifierKey, prompter, say),
      );
    });
  });
}

export function seedCommand(args: readonly string[], env: Env, io: CommandIo): Promise<number> {
  return run('seed', io, async () => {
    refuseArguments(args);
    // Both before the configuration is read and before the database is touched.
    assertSeedAllowed(env);
    requireTerminal(io);
    const say = (line: string) => io.output.write(`${line}\n`);
    await withContext(env, async (context) => {
      // The prompter is closed again before anything is written, so that Ctrl+C stops the work.
      await withPrompter(io, (prompter) =>
        confirmSeedTarget(context, env.DATABASE_URL as string, prompter, say),
      );
      const result = await seedDemo(context);
      say(
        `created ${result.branchesCreated.length} branches, ${result.setsCreated.length} permission sets, ` +
          `${result.operatorsCreated.length} operators (what already existed was left as it is)`,
      );
      for (const { username, why } of result.operatorsSkipped) {
        say(`Operator ${username} was not created: ${why}.`);
      }
      if (result.operatorsCreated.length > 0) {
        say(
          'Temporary passwords, shown only now. Each must be changed at first sign-in, within 72 hours:',
        );
        for (const operator of result.operatorsCreated) {
          say(`  ${operator.username}  ${operator.temporaryPassword}`);
        }
      }
    });
  });
}
