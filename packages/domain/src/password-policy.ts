/**
 * Password policy of ADR 0017: 10 to 128 characters after NFKC normalization, not among the common
 * passwords, not equal to the username or the display name. The same rules apply to a temporary
 * password. Login checks only the maximum length.
 */

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

/** Field codes of the contract: `too_small`, `too_big` and `password_too_weak`. */
export type PasswordIssue = 'too_small' | 'too_big' | 'password_too_weak';

/** What is hashed and compared: NFKC, so that the same text typed in two forms is one password. */
export function normalizePassword(password: string): string {
  return password.normalize('NFKC');
}

export interface PasswordContext {
  readonly username: string;
  readonly displayName: string;
  /** Receives the normalized, lower-cased password. */
  readonly isCommon: (normalizedLowerCase: string) => boolean;
}

const fold = (text: string): string => text.normalize('NFKC').trim().toLowerCase();

/** Length in code points, so that one emoji is one character. */
const lengthOf = (text: string): number => [...text].length;

/** The first rule the password breaks, or null when it is acceptable. */
export function checkPassword(password: string, context: PasswordContext): PasswordIssue | null {
  const normalized = normalizePassword(password);
  const length = lengthOf(normalized);
  if (length < PASSWORD_MIN_LENGTH) return 'too_small';
  if (length > PASSWORD_MAX_LENGTH) return 'too_big';
  const folded = fold(normalized);
  if (folded === fold(context.username) || folded === fold(context.displayName)) {
    return 'password_too_weak';
  }
  if (context.isCommon(folded)) return 'password_too_weak';
  return null;
}
