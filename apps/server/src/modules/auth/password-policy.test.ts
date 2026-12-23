import { describe, expect, it } from 'vitest';
import { checkNewPassword } from './password-policy.js';

const ctx = {
  username: 'maria.santos',
  displayName: 'Maria Santos',
  currentPassword: 'old-pass-phrase-1',
};

describe('checkNewPassword', () => {
  it('accepts a good password', () => {
    expect(checkNewPassword('a long enough phrase', ctx)).toBeUndefined();
  });
  it('counts length after NFKC, in characters', () => {
    expect(checkNewPassword('123456789', ctx)).toBe('password_too_weak');
    expect(checkNewPassword('x'.repeat(129), ctx)).toBe('password_too_weak');
    expect(checkNewPassword('ｘ'.repeat(128), ctx)).toBeUndefined();
  });
  it('refuses common passwords and the username or display name, in any case', () => {
    expect(checkNewPassword('Password123', ctx)).toBe('password_too_weak');
    expect(checkNewPassword('MARIA.SANTOS', { ...ctx, username: 'maria.santos' })).toBe(
      'password_too_weak',
    );
    expect(checkNewPassword('maria santos', ctx)).toBe('password_too_weak');
  });
  it('refuses the current password', () => {
    expect(checkNewPassword('old-pass-phrase-1', ctx)).toBe('password_unchanged');
  });
});
