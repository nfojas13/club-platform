import { describe, expect, it } from 'vitest';
import { checkPassword, normalizePassword } from './password-policy.js';

const context = {
  username: 'Anna.Cruz',
  displayName: 'Anna Cruz Reyes',
  isCommon: (p: string) => p === 'password123',
};

describe('checkPassword', () => {
  it('accepts a long enough password', () => {
    expect(checkPassword('correct horse battery', context)).toBeNull();
  });

  it('counts length after NFKC, in characters', () => {
    expect(checkPassword('123456789', context)).toBe('too_small');
    // Eight characters, but the ligature becomes three: ten after NFKC.
    expect(checkPassword('\ufb031234567', context)).toBeNull();
    expect(checkPassword('x'.repeat(128), context)).toBeNull();
    expect(checkPassword('x'.repeat(129), context)).toBe('too_big');
    // A code point outside the BMP is one character.
    expect(checkPassword('\u{1F600}'.repeat(10), context)).toBeNull();
  });

  it('refuses the username and the display name, ignoring case and width', () => {
    expect(checkPassword('anna.cruz'.padEnd(10, '.'), context)).toBeNull();
    const short = { ...context, username: 'abcdefghijk', displayName: 'Some Display Name' };
    expect(checkPassword('ABCDEFGHIJK', short)).toBe('password_too_weak');
    expect(checkPassword('some display name', short)).toBe('password_too_weak');
    expect(
      checkPassword('\uff41\uff42\uff43\uff44\uff45\uff46\uff47\uff48\uff49\uff4a\uff4b', short),
    ).toBe('password_too_weak');
  });

  it('refuses a common password, whatever its case', () => {
    expect(checkPassword('Password123', context)).toBe('password_too_weak');
  });

  it('normalizes with NFKC', () => {
    expect(normalizePassword('\ufb01')).toBe('fi');
  });
});
