import { passwordProblem } from './first-owner.js';
import type { Prompter } from './prompter.js';

/** Asks for a new password twice, not shown, until it passes the policy and both are the same. */
export async function askNewPassword(
  prompter: Prompter,
  say: (line: string) => void,
  label: string,
  names: { readonly username: string; readonly displayName: string },
): Promise<string> {
  for (;;) {
    const password = await prompter.askHidden(`${label} (10 characters or more, not shown): `);
    const problem = passwordProblem(password, names);
    if (problem !== undefined) {
      say(problem);
      continue;
    }
    if ((await prompter.askHidden('Type the password again: ')) === password) return password;
    say('The two passwords differ.');
  }
}
