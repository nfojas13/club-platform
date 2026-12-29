/**
 * Password rules of ADR 0017 for a new password: 10 (members 8, Q35) to 128 characters after NFKC, not common, not
 * equal to the username or the display name. Login checks only the maximum length (contract).
 */
export type PasswordProblem = 'password_too_weak' | 'password_unchanged';

export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 128;
/** Members type their password at a gaming PC: a shorter minimum (Q35). */
export const MIN_MEMBER_PASSWORD_LENGTH = 8;

/**
 * A short built-in list. The contract asks for the 10,000 most common passwords; that list is a
 * data file the human must choose (licence), so until it is added this catches only the worst ones.
 */
const COMMON = new Set([
  // Under 10 characters: they matter for members only.
  '12345678',
  '123456789',
  '11111111',
  '00000000',
  '87654321',
  '12341234',
  'qwertyui',
  'qwerty12',
  'qwerty123',
  'asdfghjk',
  'iloveyou',
  'sunshine',
  'princess',
  'football',
  'baseball',
  'computer',
  'internet',
  'abcd1234',
  'passw0rd',
  'p@ssw0rd',
  '1q2w3e4r',
  'mahalkita',
  'password',
  'password1',
  'password12',
  'password123',
  '1234567890',
  '12345678910',
  '0123456789',
  'qwertyuiop',
  'qwerty12345',
  'qwerty123456',
  'iloveyou123',
  'admin12345',
  'administrator',
  'welcome123',
  'letmein1234',
  'abc1234567',
  'changeme123',
  'p@ssw0rd123',
  'p@ssword123',
  '1q2w3e4r5t',
  'zaq12wsxcde',
  'internet123',
  'gamingclub1',
]);

export function checkNewPassword(
  newPassword: string,
  context: { username: string; displayName: string; currentPassword?: string },
  minLength: number = MIN_PASSWORD_LENGTH,
): PasswordProblem | undefined {
  const value = newPassword.normalize('NFKC');
  const length = [...value].length;
  if (length < minLength || length > MAX_PASSWORD_LENGTH) return 'password_too_weak';
  const lowered = value.toLowerCase();
  if (
    COMMON.has(lowered) ||
    lowered === context.username.normalize('NFKC').toLowerCase() ||
    lowered === context.displayName.normalize('NFKC').toLowerCase()
  ) {
    return 'password_too_weak';
  }
  if (
    context.currentPassword !== undefined &&
    value === context.currentPassword.normalize('NFKC')
  ) {
    return 'password_unchanged';
  }
  return undefined;
}
