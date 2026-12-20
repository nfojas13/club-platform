import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { divideHalfUp } from './rounding.js';

const UNITS_PER_CENTAVO = 600_000n; // 60 minutes x 10000 basis points, see 04 section 3

describe('divideHalfUp', () => {
  it.each([
    [0, 2, 0n],
    [149, 100, 1n],
    [150, 100, 2n],
    [151, 100, 2n],
    [250, 100, 3n],
    [-149, 100, -1n],
    [-150, 100, -2n],
    [-250, 100, -3n],
    [1, 3, 0n],
    [2, 3, 1n],
  ])('%i / %i = %i', (numerator, denominator, expected) => {
    expect(divideHalfUp(numerator, denominator)).toBe(expected);
  });

  it('is the nearest integer, halves away from zero, and symmetric', () => {
    fc.assert(
      fc.property(fc.bigInt(), fc.bigInt({ min: 1n, max: 10n ** 30n }), (n, d) => {
        const rounded = divideHalfUp(n, d);
        const twiceError = 2n * (rounded * d - n) * (n < 0n ? -1n : 1n);
        expect(twiceError > -d && twiceError <= d).toBe(true);
        expect(divideHalfUp(-n, d)).toBe(-rounded);
      }),
    );
  });

  it('matches the per-minute charges of 04, example 2, with no drift', () => {
    const totals = Array.from({ length: 60 }, (_, i) =>
      divideHalfUp(BigInt(i + 1) * 5000n * 10_000n, UNITS_PER_CENTAVO),
    );
    expect(totals.slice(0, 4)).toEqual([83n, 167n, 250n, 333n]);
    expect(totals.at(-1)).toBe(5000n);
  });

  it('stays exact above the safe integer range', () => {
    const units = (BigInt(Number.MAX_SAFE_INTEGER) * UNITS_PER_CENTAVO * 2n + 600_000n) / 2n;
    expect(divideHalfUp(units, UNITS_PER_CENTAVO)).toBe(2n ** 53n);
    expect(divideHalfUp(units - 1n, UNITS_PER_CENTAVO)).toBe(2n ** 53n - 1n);
  });

  it.each([0, -1, 0n])('refuses the denominator %s', (denominator) => {
    expect(() => divideHalfUp(1, denominator)).toThrow(
      expect.objectContaining({ code: 'invalid_denominator' }),
    );
  });

  it.each([1.5, Number.NaN, Infinity, 2 ** 53, Number.MAX_SAFE_INTEGER + 2])(
    'refuses the inexact number %s',
    (value) => {
      const error = expect.objectContaining({ code: 'not_safe_integer' }) as Error;
      expect(() => divideHalfUp(value, 1)).toThrow(error);
      expect(() => divideHalfUp(1, value)).toThrow(error);
    },
  );
});
