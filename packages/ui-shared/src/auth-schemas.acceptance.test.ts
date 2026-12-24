// P1-25: the form rules shared with mobile must never refuse what the contract accepts.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { changePasswordSchema, loginSchema, validateForm } from './index.js';

interface StringSchema {
  minLength?: number;
  maxLength?: number;
  pattern?: string;
}
const contract = JSON.parse(
  readFileSync(new URL('../../contracts/generated/openapi.json', import.meta.url), 'utf8'),
) as { components: { schemas: Record<string, StringSchema> } };
const schema = (name: string) => contract.components.schemas[name]!;

const login = (username: string, password = 'some password') =>
  validateForm(loginSchema, { username, password }).ok;
const newPassword = (value: string) =>
  validateForm(changePasswordSchema, {
    currentPassword: 'the old password',
    newPassword: value,
    confirmPassword: value,
  }).ok;
const currentPassword = (value: string) =>
  validateForm(changePasswordSchema, {
    currentPassword: value,
    newPassword: 'another password',
    confirmPassword: 'another password',
  }).ok;

describe('P1-25 shared sign-in and password form rules', () => {
  it('username bounds are those of the contract', () => {
    const { minLength, maxLength } = schema('Username');
    expect(login('a'.repeat(minLength!))).toBe(true);
    expect(login('a'.repeat(maxLength!))).toBe(true);
    expect(login('a'.repeat(minLength! - 1))).toBe(false);
    expect(login('a'.repeat(maxLength! + 1))).toBe(false);
  });

  it('new password bounds are those of the contract', () => {
    const { minLength, maxLength } = schema('Password');
    expect(newPassword('x'.repeat(minLength!))).toBe(true);
    expect(newPassword('x'.repeat(maxLength!))).toBe(true);
    expect(newPassword('x'.repeat(minLength! - 1))).toBe(false);
    expect(newPassword('x'.repeat(maxLength! + 1))).toBe(false);
  });

  it('sign-in leaves a short password to the server, which counts it', () => {
    expect(login('maria', 'x')).toBe(true);
  });

  // The server counts characters after NFKC (contract, Password). A password it let the operator
  // set must be accepted again when signing in and when changing it.
  it.each([
    ['70 emoji', '\u{1F600}'.repeat(70)],
    ['128 emoji', '\u{1F600}'.repeat(128)],
    ['100 astral letters', '\u{20000}'.repeat(100)],
  ])('a password of %s can be set, signed in with and changed', (_, value) => {
    expect(newPassword(value), 'can be set').toBe(true);
    expect(login('maria', value), 'can sign in').toBe(true);
    expect(currentPassword(value), 'can be changed').toBe(true);
  });
});
