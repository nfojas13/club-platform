import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateForm } from './auth-schemas.js';
import {
  archiveBranchSchema,
  createBranchSchema,
  localeChoices,
  organizationSchema,
  timeZoneChoices,
} from './organization.js';

afterEach(() => vi.unstubAllGlobals());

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
  it('always has the current zone', () => {
    const zones = timeZoneChoices('Old/Zone');
    expect(zones).toContain('Old/Zone');
    expect(zones).toContain('Asia/Manila');
  });

  it('offers current names and UTC instead of old ones', () => {
    vi.stubGlobal('Intl', {
      supportedValuesOf: () => ['Asia/Calcutta', 'Asia/Kolkata', 'Europe/Kiev'],
    });
    expect(timeZoneChoices('Asia/Calcutta')).toEqual([
      'Asia/Calcutta',
      'Asia/Kolkata',
      'Europe/Kyiv',
      'UTC',
    ]);
    expect(timeZoneChoices('UTC')).toEqual(['Asia/Kolkata', 'Europe/Kyiv', 'UTC']);
  });

  it('is empty when the device cannot list zones', () => {
    vi.stubGlobal('Intl', {});
    expect(timeZoneChoices('Asia/Manila')).toEqual([]);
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
