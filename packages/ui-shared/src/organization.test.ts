import { describe, expect, it } from 'vitest';
import { validateForm } from './auth-schemas.js';
import {
  archiveBranchSchema,
  createBranchSchema,
  localeChoices,
  organizationSchema,
  timeZoneChoices,
  webIdleSignOutSchema,
} from './organization.js';

describe('branch and organization forms', () => {
  it('accepts a code of the contract and refuses others', () => {
    expect(validateForm(createBranchSchema, { code: 'MNL-2', name: ' Manila ' })).toEqual({
      ok: true,
      data: { code: 'MNL-2', name: 'Manila' },
    });
    for (const [code, problem] of [
      ['', 'required'],
      ['A', 'too_small'],
      ['A'.repeat(17), 'too_big'],
      ['-AB', 'invalid_format'],
      ['ab', 'invalid_format'],
    ]) {
      expect(validateForm(createBranchSchema, { code, name: 'x' })).toEqual({
        ok: false,
        errors: { code: problem },
      });
    }
  });

  it('allows no reason, trims one and limits it', () => {
    expect(validateForm(archiveBranchSchema, { reason: '  ' })).toEqual({
      ok: true,
      data: { reason: '' },
    });
    expect(validateForm(archiveBranchSchema, { reason: ' closed ' })).toEqual({
      ok: true,
      data: { reason: 'closed' },
    });
    for (const length of [100, 101, 500]) {
      expect(validateForm(archiveBranchSchema, { reason: 'x'.repeat(length) }).ok).toBe(true);
    }
    expect(validateForm(archiveBranchSchema, { reason: 'x'.repeat(501) })).toEqual({
      ok: false,
      errors: { reason: 'too_big' },
    });
    expect(validateForm(archiveBranchSchema, { reason: 'a\u0007b' })).toEqual({
      ok: false,
      errors: { reason: 'invalid_format' },
    });
  });

  it('refuses an empty or malformed time zone', () => {
    expect(validateForm(organizationSchema, { name: 'Club', timeZone: 'Asia/Manila' }).ok).toBe(
      true,
    );
    expect(validateForm(organizationSchema, { name: 'Club', timeZone: 'a b' }).ok).toBe(false);
  });
});

describe('time zone choices', () => {
  const listed = ['Asia/Kolkata', 'Asia/Manila', 'UTC'];

  it('offers the server list as it is', () => {
    expect(timeZoneChoices(listed, 'Asia/Manila')).toEqual(listed);
  });

  it('keeps a stored zone that is not listed', () => {
    expect(timeZoneChoices(listed, 'Asia/Calcutta', 'UTC')).toEqual(['Asia/Calcutta', ...listed]);
  });
});

describe('language choices', () => {
  it('keeps the current locale and its region', () => {
    expect(localeChoices('en-PH')).toEqual([
      { language: 'en', locale: 'en-PH' },
      { language: 'fil', locale: 'fil-PH' },
    ]);
  });

  it('keeps a locale of an unknown language as a choice of its own', () => {
    expect(localeChoices('ja').map((choice) => choice.locale)).toEqual(['ja', 'en', 'fil']);
  });
});

describe('web idle sign-out minutes', () => {
  const check = (webIdleSignOutMinutes: string) =>
    validateForm(webIdleSignOutSchema, { webIdleSignOutMinutes });

  it.each(['5', '30', '1440'])('accepts %s', (value) => {
    expect(check(value).ok).toBe(true);
  });

  it.each([
    ['', 'required'],
    ['4', 'too_small'],
    ['1441', 'too_big'],
    ['30.5', 'invalid_format'],
    ['-5', 'invalid_format'],
    ['1e3', 'invalid_format'],
  ])('refuses %j as %s', (value, code) => {
    expect(check(value)).toEqual({ ok: false, errors: { webIdleSignOutMinutes: code } });
  });
});
