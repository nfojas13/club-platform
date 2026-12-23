import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatDate, formatDateTime, formatTime } from './datetime.js';

describe('date and time formatting', () => {
  it('converts UTC to Manila by default', () => {
    expect(formatDateTime('2026-12-23T06:05:00Z')).toBe('Dec 23, 2026, 2:05 PM');
  });

  it('moves to the next local day and year', () => {
    expect(formatDateTime('2026-12-31T16:00:00Z')).toBe('Jan 1, 2027, 12:00 AM');
    expect(formatDateTime('2026-12-31T15:59:59.999999Z')).toBe('Dec 31, 2026, 11:59 PM');
  });

  it('writes noon as 12 PM', () => {
    expect(formatTime('2026-06-01T04:00:00Z')).toBe('12:00 PM');
  });

  it('uses the given time zone, with daylight saving', () => {
    const timeZone = 'America/New_York';
    expect(formatTime('2026-01-15T12:00:00Z', { timeZone })).toBe('7:00 AM');
    expect(formatTime('2026-07-15T12:00:00Z', { timeZone })).toBe('8:00 AM');
    expect(formatDate('2026-01-01T00:00:00Z', { timeZone })).toBe('Dec 31, 2025');
  });

  it('uses Filipino month names', () => {
    expect(formatDate('2026-12-23T06:05:00.123Z', { language: 'fil' })).toBe('Dis 23, 2026');
    expect(formatDate('2026-01-05T00:00:00Z', { language: 'fil' })).toBe('Ene 5, 2026');
  });

  it('accepts a Date', () => {
    expect(formatDate(new Date(0), { timeZone: 'UTC' })).toBe('Jan 1, 1970');
  });

  it.each([
    '2026-12-23',
    '2026-12-23T06:05:00',
    '2026-12-23T06:05:00+08:00',
    '2026-02-30T00:00:00Z',
    '2026-01-01T24:00:00Z',
    'yesterday',
  ])('refuses %s', (value) => {
    expect(() => formatDate(value)).toThrow(RangeError);
  });

  it('refuses an invalid Date and an unknown or empty time zone', () => {
    expect(() => formatDate(new Date(NaN))).toThrow(RangeError);
    expect(() => formatDate(new Date(0), { timeZone: 'Mars/Base' })).toThrow(RangeError);
    expect(() => formatDate(new Date(0), { timeZone: '' })).toThrow(RangeError);
  });
});

describe('an engine that ignores hour12: false', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('still shows the right half of the day', async () => {
    const Real = Intl.DateTimeFormat;
    const forced = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locale, options) {
      return new Real(locale, { ...options, hour12: true });
    });
    // A fresh module, so no formatter made before the mock is reused.
    vi.resetModules();
    const { formatTime } = await import('./datetime.js');

    expect(
      ['16:00', '17:05', '04:00', '06:05', '15:59'].map((utc) =>
        formatTime(`2026-12-23T${utc}:00Z`),
      ),
    ).toEqual(['12:00 AM', '1:05 AM', '12:00 PM', '2:05 PM', '11:59 PM']);
    expect(forced).toHaveBeenCalled();
  });
});
