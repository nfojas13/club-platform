import type { SetupContext } from './context.js';
import { SetupRefusedError } from './context.js';
import {
  createFirstOwner,
  fieldProblem,
  isDatabaseTimeZone,
  passwordProblem,
  refuseIfAlreadySetUp,
} from './first-owner.js';
import type { Prompter } from './prompter.js';

/** Asks the questions of `pnpm db:create-owner` and creates the organization and the owner. */
export async function askAndCreateOwner(
  context: SetupContext,
  prompter: Prompter,
  say: (line: string) => void,
): Promise<void> {
  await refuseIfAlreadySetUp(context.database);

  const field = async (
    label: string,
    check: (value: string) => string | undefined,
    fallback?: string,
  ): Promise<string> => {
    for (;;) {
      const typed = (
        await prompter.ask(`${label}${fallback === undefined ? '' : ` [${fallback}]`}: `)
      ).trim();
      const value = typed === '' && fallback !== undefined ? fallback : typed;
      const problem = check(value);
      if (problem === undefined) return value;
      say(problem);
    }
  };

  say('First-run setup: this creates your organization and its first owner.');
  const organizationName = await field('Organization name', fieldProblem.organizationName);
  say('The currency is permanent: it can NEVER be changed after this step.');
  const currency = await field(
    'Currency (type PHP, the only one supported)',
    fieldProblem.currency,
  );
  let timeZone: string;
  for (;;) {
    timeZone = await field('Time zone', fieldProblem.timeZone, 'Asia/Manila');
    if (await isDatabaseTimeZone(context.database, timeZone)) break;
    say('Use the exact spelling, such as Asia/Manila.');
  }
  const defaultLocale = await field('Default language', fieldProblem.defaultLocale, 'en');
  const username = await field('Owner user name', fieldProblem.username);
  const displayName = await field('Owner display name', fieldProblem.displayName);

  let password: string;
  for (;;) {
    password = await prompter.askHidden('Owner password (10 characters or more, not shown): ');
    const problem = passwordProblem(password, { username, displayName });
    if (problem !== undefined) {
      say(problem);
      continue;
    }
    if ((await prompter.askHidden('Type the password again: ')) === password) break;
    say('The two passwords differ.');
  }

  say(`\nOrganization: ${organizationName}`);
  say(`Currency:     ${currency} (permanent)`);
  say(`Time zone:    ${timeZone}`);
  say(`Language:     ${defaultLocale}`);
  say(`Owner:        ${username} (${displayName})`);
  if ((await prompter.ask('Type yes to create: ')).trim().toLowerCase() !== 'yes') {
    throw new SetupRefusedError('Not confirmed; nothing was changed.');
  }
  // Nothing more is asked. The terminal is given back first, so that Ctrl+C stops the work below
  // (and the database rolls the open transaction back).
  prompter.close();
  await createFirstOwner(context, {
    organizationName,
    currency,
    timeZone,
    defaultLocale,
    username,
    displayName,
    password,
  });
  say('Done. Sign in to the manager app with that user name and password.');
}
