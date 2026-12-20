import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isIanaTimeZone, toLocalTime } from './time.js';

const at = (hours: number, minutes = 0, seconds = 0) => hours * 3600 + minutes * 60 + seconds;
const local = (iso: string, timeZone: string) => toLocalTime(new Date(iso), timeZone);

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('toLocalTime', () => {
  it.each([
    ['2026-12-20T15:59:59.999Z', 7, at(23, 59, 59)],
    ['2026-12-20T16:00:00Z', 1, at(0)],
    ['2026-12-21T09:58:30Z', 1, at(17, 58, 30)],
  ])('converts %s to Manila', (iso, weekday, secondOfDay) => {
    expect(local(iso, 'Asia/Manila')).toEqual({ weekday, secondOfDay });
  });

  it('is always 8 hours ahead of UTC in Manila', () => {
    const dates = fc.date({
      min: new Date('2000-01-01T00:00:00Z'),
      max: new Date('2100-01-01T00:00:00Z'),
      noInvalidDate: true,
    });
    fc.assert(
      fc.property(dates, (instant) => {
        const shifted = new Date(instant.getTime() + 8 * 3_600_000);
        expect(toLocalTime(instant, 'Asia/Manila')).toEqual({
          weekday: shifted.getUTCDay() || 7,
          secondOfDay: at(shifted.getUTCHours(), shifted.getUTCMinutes(), shifted.getUTCSeconds()),
        });
      }),
    );
  });

  it('jumps over the skipped hour in New York', () => {
    expect(local('2026-03-08T06:59:59Z', 'America/New_York').secondOfDay).toBe(at(1, 59, 59));
    expect(local('2026-03-08T07:00:00Z', 'America/New_York').secondOfDay).toBe(at(3));
  });

  it('reads the repeated hour twice in New York', () => {
    const reading = { weekday: 7, secondOfDay: at(1, 30) };
    expect(local('2026-11-01T05:30:00Z', 'America/New_York')).toEqual(reading);
    expect(local('2026-11-01T06:30:00Z', 'America/New_York')).toEqual(reading);
    expect(local('2026-11-01T07:00:00Z', 'America/New_York').secondOfDay).toBe(at(2));
  });

  it('changes the weekday when midnight itself is skipped, as in Santiago', () => {
    expect(local('2026-09-06T03:59:59Z', 'America/Santiago')).toEqual({
      weekday: 6,
      secondOfDay: at(23, 59, 59),
    });
    expect(local('2026-09-06T04:00:00Z', 'America/Santiago')).toEqual({
      weekday: 7,
      secondOfDay: at(1),
    });
  });

  it.each(['UTC', 'Asia/Manila', 'America/New_York'])('ignores a machine in %s', (machine) => {
    vi.stubEnv('TZ', machine);
    const instant = new Date('2026-12-20T16:30:00Z');
    // Proves that the stub changed the zone of this process.
    const machineHour = { UTC: 16, 'Asia/Manila': 0, 'America/New_York': 11 }[machine];
    expect(instant.getHours()).toBe(machineHour);
    expect(toLocalTime(instant, 'Asia/Manila')).toEqual({ weekday: 1, secondOfDay: at(0, 30) });
    expect(toLocalTime(instant, 'Europe/London')).toEqual({ weekday: 7, secondOfDay: at(16, 30) });
  });

  it('refuses an invalid Date', () => {
    expect(() => toLocalTime(new Date(Number.NaN), 'UTC')).toThrow(
      expect.objectContaining({ code: 'invalid_instant' }),
    );
  });
});

describe('time zone names', () => {
  const refuse = (timeZone: string) => {
    expect(isIanaTimeZone(timeZone)).toBe(false);
    expect(() => toLocalTime(new Date(0), timeZone)).toThrow(
      expect.objectContaining({ code: 'invalid_time_zone' }),
    );
  };

  it.each(['Asia/Manila', 'asia/manila', 'UTC', 'utc', 'America/Argentina/Buenos_Aires'])(
    'accepts %s',
    (timeZone) => {
      expect(isIanaTimeZone(timeZone)).toBe(true);
    },
  );

  it('accepts every zone that Intl lists', () => {
    const zones = Intl.supportedValuesOf('timeZone');
    expect(zones.length).toBeGreaterThan(400);
    expect(zones.filter((timeZone) => !isIanaTimeZone(timeZone))).toEqual([]);
  });

  it.for(['', 'Asia/Atlantis', '+08:00', '-0500', ' UTC', 'UTC\n', undefined, null, ['UTC']])(
    'refuses %j',
    (value) => {
      refuse(value as string);
    },
  );

  // PST would otherwise be Los Angeles, not Philippine Standard Time.
  it.each(['PST', 'CST', 'BST', 'ACT', 'IST', 'EST', 'PRC', 'GMT', 'SystemV/PST8', 'systemv/pst8'])(
    'refuses the abbreviation or legacy name %s',
    refuse,
  );

  it('refuses a lookalike letter before and after the real zone is cached', () => {
    const kelvinSign = 'Asia/\u212Aarachi';
    refuse(kelvinSign);
    expect(isIanaTimeZone('Asia/Karachi')).toBe(true);
    refuse(kelvinSign);
  });
});
