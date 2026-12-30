import { describe, expect, it } from 'vitest';
import { validateForm } from './auth-schemas.js';
import { offlineTimeoutSchema, staffCodeSchema, stationSchema } from './host-schemas.js';

const station = { number: ' 7 ', name: 'PC 7', trialReleaseMinutes: '' };

describe('host schemas', () => {
  it('reads numbers from text, and an empty trial release as none', () => {
    expect(validateForm(stationSchema, station)).toEqual({
      ok: true,
      data: { number: 7, name: 'PC 7', trialReleaseMinutes: null },
    });
  });

  it.each([
    ['', 'required'],
    ['1.5', 'invalid_format'],
    ['0', 'too_small'],
    ['10000', 'too_big'],
  ])('refuses the seat number %j', (number, code) => {
    expect(validateForm(stationSchema, { ...station, number })).toEqual({
      ok: false,
      errors: { number: code },
    });
  });

  it('keeps the offline timeout between 60 and 600 seconds', () => {
    const check = (offlineTimeoutSeconds: string) =>
      validateForm(offlineTimeoutSchema, { offlineTimeoutSeconds }).ok;
    expect(['59', '60', '600', '601', ''].map(check)).toEqual([false, true, true, false, false]);
  });

  it('takes a staff code of 8 to 64 characters as typed', () => {
    const check = (staffCode: string) => validateForm(staffCodeSchema, { staffCode });
    expect(check(' 1234567 ')).toEqual({ ok: true, data: { staffCode: ' 1234567 ' } });
    expect(check('1234567').ok).toBe(false);
    expect(check('x'.repeat(65)).ok).toBe(false);
  });
});
