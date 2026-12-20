// Acceptance tests for P1-09: local time selects the tariff (rule 5) and survives DST (rule 11).
// Expected values are worked out by hand from the published UTC offsets.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { divideHalfUp, DomainError, isIanaTimeZone, toLocalTime } from '../src/index.js';

const MANILA = 'Asia/Manila'; // UTC+8, no DST
const NEW_YORK = 'America/New_York'; // UTC-5, or UTC-4 from 8 March to 1 November 2026
const KOLKATA = 'Asia/Kolkata'; // UTC+5:30
const MINUTE_MS = 60_000;

const local = (instant: string, timeZone: string) => toLocalTime(new Date(instant), timeZone);
const at = (weekday: number, hour: number, minute = 0, second = 0) => ({
  weekday,
  secondOfDay: hour * 3600 + minute * 60 + second,
});

describe('UTC to local time', () => {
  it.each([
    ['Sunday 23:59:59', '2026-12-20T15:59:59Z', at(7, 23, 59, 59)],
    ['Monday 00:00:00, not 24:00', '2026-12-20T16:00:00Z', at(1, 0)],
    ['Monday 07:59:59, still Sunday in UTC', '2026-12-20T23:59:59Z', at(1, 7, 59, 59)],
    ['Friday 00:00, a new year', '2026-12-31T16:00:00Z', at(5, 0)],
    ['Tuesday 00:00, 29 February', '2028-02-28T16:00:00Z', at(2, 0)],
  ])('Manila: %s', (_name, instant, expected) => {
    expect(local(instant, MANILA)).toEqual(expected);
  });

  it('drops milliseconds instead of rounding into the next day', () => {
    expect(local('2026-12-20T15:59:59.999Z', MANILA)).toEqual(at(7, 23, 59, 59));
  });

  it('handles a half-hour offset', () => {
    expect(local('2026-12-20T18:29:59Z', KOLKATA)).toEqual(at(7, 23, 59, 59));
    expect(local('2026-12-20T18:30:00Z', KOLKATA)).toEqual(at(1, 0));
  });

  it('matches plain arithmetic for a zone with a fixed offset', () => {
    const range = { min: Date.UTC(2000, 0, 1) / 1000, max: Date.UTC(2037, 0, 1) / 1000 };
    fc.assert(
      fc.property(fc.integer(range), (epochSecond) => {
        const shifted = epochSecond + 8 * 3600;
        // 1 January 1970 was a Thursday (4).
        expect(toLocalTime(new Date(epochSecond * 1000), MANILA)).toEqual({
          weekday: ((Math.floor(shifted / 86_400) + 3) % 7) + 1,
          secondOfDay: shifted % 86_400,
        });
      }),
    );
  });
});

describe('rule-11 clock changes in New York', () => {
  it.each([
    ['before the skipped hour', '2026-03-08T06:59:59Z', at(7, 1, 59, 59)],
    ['02:00 does not exist, so 03:00', '2026-03-08T07:00:00Z', at(7, 3)],
    ['01:30 the first time', '2026-11-01T05:30:00Z', at(7, 1, 30)],
    ['end of the first 01:xx hour', '2026-11-01T05:59:59Z', at(7, 1, 59, 59)],
    ['01:00 again', '2026-11-01T06:00:00Z', at(7, 1)],
    ['01:30 the second time', '2026-11-01T06:30:00Z', at(7, 1, 30)],
    ['after the repeated hour', '2026-11-01T07:00:00Z', at(7, 2)],
    ['midnight in summer', '2026-07-01T04:00:00Z', at(3, 0)],
    ['midnight in winter', '2026-12-21T05:00:00Z', at(1, 0)],
  ])('%s', (_name, instant, expected) => {
    expect(local(instant, NEW_YORK)).toEqual(expected);
  });

  it.each([
    // Local Sunday in UTC: start, end, its length, and how long 01:xx and 02:xx last.
    ['23-hour', '2026-03-08T05:00:00Z', '2026-03-09T04:00:00Z', 1380, 60, 0],
    ['25-hour', '2026-11-01T04:00:00Z', '2026-11-02T05:00:00Z', 1500, 120, 60],
  ])('bills a %s day by real elapsed minutes', (_name, start, end, total, hour1, hour2) => {
    const hours: number[] = [];
    const last = Date.parse(end) - MINUTE_MS;
    for (let time = Date.parse(start); time <= last; time += MINUTE_MS) {
      const { weekday, secondOfDay } = toLocalTime(new Date(time), NEW_YORK);
      if (weekday === 7) hours.push(Math.floor(secondOfDay / 3600));
    }
    expect(hours).toHaveLength(total);
    expect(hours.filter((hour) => hour === 1)).toHaveLength(hour1);
    expect(hours.filter((hour) => hour === 2)).toHaveLength(hour2);
  });
});

describe('rule-05 remaining time follows the local tariff schedule', () => {
  /** Example 9 of 04 section 8: how many minutes a deposit lasts from `start`. */
  function minutesFor(depositMinor: bigint, start: string): number {
    let accrued = 0n; // sixtieths of a centavo
    for (let count = 0; ; count += 1) {
      const time = new Date(Date.parse(start) + count * MINUTE_MS);
      const { secondOfDay } = toLocalTime(time, MANILA);
      accrued += secondOfDay < 8 * 3600 ? 4000n : secondOfDay < 18 * 3600 ? 5000n : 8000n;
      if (divideHalfUp(accrued, 60n) > depositMinor) return count;
    }
  }

  it.each([
    ['10:00', '2026-12-21T02:00:00Z', 9 * 60 + 15],
    ['19:00, past midnight', '2026-12-21T11:00:00Z', 7 * 60 + 30],
  ])('PHP 500 from %s', (_name, start, expected) => {
    expect(minutesFor(50_000n, start)).toBe(expected);
  });
});

describe('invalid input', () => {
  const code = (action: () => unknown) => {
    try {
      action();
    } catch (error) {
      return error instanceof DomainError ? error.code : error;
    }
    return 'nothing thrown';
  };

  it.each([MANILA, NEW_YORK, KOLKATA, 'UTC'])('accepts the zone %s', (timeZone) => {
    expect(isIanaTimeZone(timeZone)).toBe(true);
  });

  it.each(['', 'Asia/Nowhere', '+08:00', '-05:00', '+08', '+0800', ' Asia/Manila'])(
    'refuses the zone %j',
    (timeZone) => {
      expect(isIanaTimeZone(timeZone)).toBe(false);
      expect(code(() => local('2026-12-21T00:00:00Z', timeZone))).toBe('invalid_time_zone');
    },
  );

  it('refuses a missing zone instead of using the zone of the machine', () => {
    const missing = undefined as unknown as string;
    expect(isIanaTimeZone(missing)).toBe(false);
    expect(code(() => local('2026-12-21T00:00:00Z', missing))).toBe('invalid_time_zone');
  });

  it('refuses an invalid instant', () => {
    expect(code(() => toLocalTime(new Date(NaN), MANILA))).toBe('invalid_instant');
  });
});
