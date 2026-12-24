import { describe, expect, it } from 'vitest';
import { changePasswordSchema, loginSchema, validateForm } from './auth-schemas.js';
import { waitTime } from './wait.js';

const login = (username: string, password: string) =>
  validateForm(loginSchema, { username, password });
const change = (currentPassword: string, newPassword: string, confirmPassword = newPassword) =>
  validateForm(changePasswordSchema, { currentPassword, newPassword, confirmPassword });

describe('loginSchema', () => {
  it('trims the username and keeps the password as typed', () => {
    expect(login('  ana.cruz ', ' x ')).toEqual({
      ok: true,
      data: { username: 'ana.cruz', password: ' x ' },
    });
  });

  it.each([
    ['', 'required'],
    ['ab', 'too_small'],
    ['a'.repeat(65), 'too_big'],
    ['ana cruz', 'invalid_format'],
  ])('refuses the username %j', (username, code) => {
    expect(login(username, 'x')).toEqual({ ok: false, errors: { username: code } });
  });

  it('asks only for some password of at most 128 characters', () => {
    expect(login('ana', 'x').ok).toBe(true);
    expect(login('ana', '')).toEqual({ ok: false, errors: { password: 'required' } });
    expect(login('ana', 'x'.repeat(129))).toEqual({ ok: false, errors: { password: 'too_big' } });
  });
});

describe('changePasswordSchema', () => {
  it('accepts a new password of 10 to 128 characters', () => {
    expect(change('old', 'x'.repeat(10)).ok).toBe(true);
    expect(change('old', 'x'.repeat(128)).ok).toBe(true);
  });

  it.each([
    ['', 'required'],
    ['x'.repeat(9), 'too_small'],
    ['x'.repeat(129), 'too_big'],
  ])('refuses the new password %j', (value, code) => {
    expect(change('old', value)).toMatchObject({ errors: { newPassword: code } });
  });

  it('counts characters after NFKC, as the server does', () => {
    // Five emoji are ten UTF-16 units but five characters.
    expect(change('old', '😀'.repeat(5))).toMatchObject({ errors: { newPassword: 'too_small' } });
    // One ligature becomes two characters.
    expect(change('old', `${'x'.repeat(8)}ﬁ`).ok).toBe(true);
  });

  it('refuses an unchanged password and a different confirmation', () => {
    expect(change('same-password', 'same-password')).toMatchObject({
      errors: { newPassword: 'password_unchanged' },
    });
    expect(change('old', 'new-password-1', 'new-password-2')).toEqual({
      ok: false,
      errors: { confirmPassword: 'password_mismatch' },
    });
  });
});

describe('waitTime', () => {
  it.each([
    [1, { minutes: 0, seconds: 1 }],
    [59.2, { minutes: 1, seconds: 0 }],
    [90, { minutes: 1, seconds: 30 }],
    [900, { minutes: 15, seconds: 0 }],
  ])('splits %s seconds', (seconds, parts) => {
    expect(waitTime(seconds)).toEqual(parts);
  });
});
