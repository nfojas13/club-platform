// Form rules for members, shared by web and mobile. Like the operator rules they only spare the
// operator a round trip: the server checks everything again, and also refuses common passwords and
// the username or display name as a password.
import { z } from 'zod';
import { nameSchema, passwordOfAtLeast, usernameSchema } from './operator-schemas.js';

/** Shorter than an operator's (contract `MemberPassword`). */
const memberPassword = passwordOfAtLeast(8);

export const createMemberSchema = z.object({
  displayName: nameSchema,
  username: usernameSchema,
  temporaryPassword: memberPassword,
  homeBranchId: z.string().min(1, { error: 'required' }),
  /** The member agreed to the club storing their data. Unticked counts as not filled in. */
  consent: z.boolean().refine((ticked) => ticked, { error: 'required' }),
});
export const resetMemberPasswordSchema = z.object({ temporaryPassword: memberPassword });
