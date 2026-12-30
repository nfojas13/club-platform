import { describe, expect, it } from 'vitest';
import { validateForm } from './auth-schemas.js';
import { createMemberSchema, resetMemberPasswordSchema } from './member-schemas.js';

const typed = {
  displayName: ' Cora ',
  username: 'cora',
  temporaryPassword: 'fake-pw1',
  homeBranchId: 'mnl',
  consent: true,
};

describe('member forms', () => {
  it('accepts 8 characters, fewer than an operator needs, and trims the name', () => {
    const result = validateForm(createMemberSchema, typed);
    expect(result.ok && result.data.displayName).toBe('Cora');
  });

  it('needs the consent tick and a home branch', () => {
    expect(
      validateForm(createMemberSchema, { ...typed, consent: false, homeBranchId: '' }),
    ).toEqual({ ok: false, errors: { consent: 'required', homeBranchId: 'required' } });
  });

  it.each([
    ['', 'required'],
    ['a'.repeat(7), 'too_small'],
    ['a'.repeat(129), 'too_big'],
  ])('refuses a password of %j characters', (temporaryPassword, code) => {
    expect(validateForm(resetMemberPasswordSchema, { temporaryPassword })).toEqual({
      ok: false,
      errors: { temporaryPassword: code },
    });
  });
});
