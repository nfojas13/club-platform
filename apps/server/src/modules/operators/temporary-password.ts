import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, checkNewPassword } from '../auth/index.js';

/** The field codes of the contract for a temporary password. */
export type TemporaryPasswordIssue = 'too_small' | 'too_big' | 'password_too_weak';

/**
 * The password policy of ADR 0017 for a temporary password: the SAME rules, list and limits as
 * change-password (`checkNewPassword` of the auth module). Only the answer differs: the contract
 * names a too short or too long value `too_small` or `too_big` in a request body, while
 * change-password reports every refusal as `password_too_weak`. Length counts characters after NFKC.
 */
export function checkTemporaryPassword(
  password: string,
  context: { readonly username: string; readonly displayName: string },
  minLength: number = MIN_PASSWORD_LENGTH,
): TemporaryPasswordIssue | undefined {
  const length = [...password.normalize('NFKC')].length;
  if (length < minLength) return 'too_small';
  if (length > MAX_PASSWORD_LENGTH) return 'too_big';
  return checkNewPassword(password, context, minLength) === undefined
    ? undefined
    : 'password_too_weak';
}
