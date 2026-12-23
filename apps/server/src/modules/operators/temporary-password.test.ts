import { describe, expect, it } from 'vitest';
import { checkTemporaryPassword } from './temporary-password.js';

// Moved from packages/domain/src/password-policy.test.ts, which tested the copy of the policy that
// P1-17 had written before P1-14 was merged. The rules are now those of the auth module.
const context = { username: 'Anna.Cruz', displayName: 'Anna Cruz Reyes' };

describe('checkTemporaryPassword', () => {
  it('accepts a long enough password', () => {
    expect(checkTemporaryPassword('correct horse battery', context)).toBeUndefined();
  });

  it('counts length after NFKC, in characters', () => {
    expect(checkTemporaryPassword('123456789', context)).toBe('too_small');
    // Seven characters and a ligature that becomes three: ten after NFKC.
    expect(checkTemporaryPassword('\ufb031234567', context)).toBeUndefined();
    expect(checkTemporaryPassword('x'.repeat(128), context)).toBeUndefined();
    expect(checkTemporaryPassword('x'.repeat(129), context)).toBe('too_big');
    // A code point outside the BMP is one character.
    expect(checkTemporaryPassword('\u{1F600}'.repeat(10), context)).toBeUndefined();
  });

  it('refuses the username and the display name, ignoring case and width', () => {
    expect(checkTemporaryPassword('anna.cruz'.padEnd(10, '.'), context)).toBeUndefined();
    const short = { username: 'abcdefghijk', displayName: 'Some Display Name' };
    expect(checkTemporaryPassword('ABCDEFGHIJK', short)).toBe('password_too_weak');
    expect(checkTemporaryPassword('some display name', short)).toBe('password_too_weak');
    expect(
      checkTemporaryPassword(
        '\uff41\uff42\uff43\uff44\uff45\uff46\uff47\uff48\uff49\uff4a\uff4b',
        short,
      ),
    ).toBe('password_too_weak');
  });

  it('refuses a common password, whatever its case', () => {
    expect(checkTemporaryPassword('Password123', context)).toBe('password_too_weak');
    // Moved from validation.test.ts ('knows its list and nothing else'): the list is the auth module's.
    expect(checkTemporaryPassword('a perfectly fine one', context)).toBeUndefined();
  });
});
