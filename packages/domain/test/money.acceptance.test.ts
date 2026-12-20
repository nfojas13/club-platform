// Acceptance tests for P1-09, derived from docs/architecture/03 section 2 and 04 section 3.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DomainError, divideHalfUp, Money, toLocalTime } from '../src/index.js';

const MAX = Number.MAX_SAFE_INTEGER; // 9007199254740991
const php = (minor: number | bigint) => Money.of(minor, 'PHP');
const minors = (amounts: readonly Money[]) => amounts.map((amount) => amount.minor);
const abs = (value: bigint) => (value < 0n ? -value : value);

/** The code of the DomainError thrown by `action`; any other outcome fails the test. */
function errorCode(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
  throw new Error('Expected a DomainError, but nothing was thrown');
}

describe('worked examples of 04 section 3', () => {
  const UNITS_PER_CENTAVO = 600_000n; // 60 minutes x 10000 basis points

  /** Charges per minute: accrue exactly, quantize the running total, charge the difference. */
  function charges(
    ratesPerMinute: readonly number[],
    { discountBp = 0, total = (metered: Money) => metered, quantize = nearestCentavo } = {},
  ): number[] {
    let accrued = 0n;
    let charged = php(0);
    return ratesPerMinute.map((rate) => {
      accrued += BigInt(rate) * BigInt(10_000 - discountBp);
      const next = total(quantize(accrued));
      const charge = next.subtract(charged);
      charged = next;
      return charge.minor;
    });
  }
  const nearestCentavo = (accrued: bigint) => php(divideHalfUp(accrued, UNITS_PER_CENTAVO));
  const minutes = (count: number, rate: number) => Array<number>(count).fill(rate);
  const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

  it('example 2: 60 minutes at 5000 per hour charge exactly 5000, starting 83, 84, 83, 83', () => {
    const result = charges(minutes(60, 5000));
    expect(result.slice(0, 4)).toEqual([83, 84, 83, 83]);
    expect(sum(result)).toBe(5000);
  });

  it('example 3: start fee 1000 and minimum 3000 at 6000 per hour are taken once', () => {
    const minimum = php(3000);
    const result = charges(minutes(30, 6000), {
      total: (metered) => {
        const withFee = php(1000).add(metered);
        return withFee.compare(minimum) < 0 ? minimum : withFee;
      },
    });
    expect(result).toEqual([3000, ...minutes(19, 0), ...minutes(10, 100)]);
    expect([1, 20, 21, 25, 30].map((minute) => sum(result.slice(0, minute)))).toEqual([
      3000, 3000, 3100, 3500, 4000,
    ]);
  });

  it('example 4: a minute uses the rate in force at its local start, across 18:00 in Manila', () => {
    // 17:58:30, 17:59:30 and 18:00:30 in Manila (UTC+8)
    const starts = ['2026-12-21T09:58:30Z', '2026-12-21T09:59:30Z', '2026-12-21T10:00:30Z'];
    const rates = starts.map((start) =>
      toLocalTime(new Date(start), 'Asia/Manila').secondOfDay < 18 * 3600 ? 5000 : 8000,
    );
    expect(charges(rates)).toEqual([83, 84, 133]);
  });

  it('example 5: rounding up to 500 at 5000 per hour charges 500 at minutes 1, 7 and 13', () => {
    const step = 500n * UNITS_PER_CENTAVO;
    const result = charges(minutes(18, 5000), {
      quantize: (accrued) => {
        const nearest = divideHalfUp(accrued, step);
        return php(500n * (nearest * step < accrued ? nearest + 1n : nearest));
      },
    });
    const block = [500, 0, 0, 0, 0, 0];
    expect(result).toEqual([...block, ...block, ...block]);
  });

  it('example 6: a 10% discount on 5000 per hour charges exactly 75 every minute', () => {
    expect(charges(minutes(60, 5000), { discountBp: 1000 })).toEqual(minutes(60, 75));
  });
});

describe('rounding half up, on the magnitude', () => {
  it.each([
    [0, 7, 0n],
    [1, 2, 1n],
    [3, 2, 2n],
    [5, 2, 3n], // half to even would give 2
    [249, 100, 2n],
    [251, 100, 3n],
    [1, 3, 0n],
    [2, 3, 1n],
    [-1, 2, -1n],
    [-5, 2, -3n],
    [-249, 100, -2n],
    [-1, 3, 0n],
  ])('%i / %i gives %s', (numerator, denominator, expected) => {
    expect(divideHalfUp(numerator, denominator)).toBe(expected);
  });

  it('always gives the nearest integer, and the one farther from zero on an exact half', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 40n), max: 10n ** 40n }),
        fc.oneof(fc.bigInt({ min: 1n, max: 12n }), fc.bigInt({ min: 1n, max: 10n ** 20n })),
        (numerator, denominator) => {
          const product = divideHalfUp(numerator, denominator) * denominator;
          const doubledError = 2n * abs(numerator - product);
          expect(doubledError <= denominator).toBe(true);
          if (doubledError === denominator) expect(abs(product) > abs(numerator)).toBe(true);
        },
      ),
    );
  });

  it('scales in one rounding step, not two', () => {
    // 149 / 300 = 0.4967. Rounding 149 / 3 to 50 first, then 50 / 100, would give 1.
    expect(php(1).scale(149, 300).minor).toBe(0);
    expect(php(333).scale(1, 2).minor).toBe(167);
  });

  it('stays exact when the intermediate product is beyond 2^53', () => {
    expect(php(MAX).scale(MAX, MAX).minor).toBe(MAX);
    expect(php(MAX).scale(1, 2).minor).toBe(4503599627370496); // ...495.5 rounds up
    // 9007199254740991 x 0.9999 = 9006298534815516.9009
    expect(php(MAX).scale(9999, 10_000).minor).toBe(9006298534815517);
  });
});

describe('splitting by largest remainder', () => {
  it.each([
    [100, [1, 1, 1], [34, 33, 33]], // tie: earlier part first
    [5, [1, 1], [3, 2]],
    [10, [3, 3, 1], [4, 4, 2]], // 4.29, 4.29, 1.43: the last has the largest remainder
    [100, [1, 1, 4], [17, 17, 66]], // two centavos left over, three equal remainders
    [1000, [1, 2, 3], [167, 333, 500]],
    [101, [1, 0, 1], [51, 0, 50]],
    [1, [0, 1], [0, 1]],
    [0, [1, 2], [0, 0]],
    [-100, [1, 1, 1], [-34, -33, -33]],
    [-1, [0, 1], [0, -1]],
  ])('%i over weights %j gives %j', (total, weights, expected) => {
    expect(minors(php(total).split(weights))).toEqual(expected);
  });

  it('gives parts that sum to the total, each extra centavo going to the largest remainder', () => {
    const weights = fc
      .array(fc.oneof(fc.nat({ max: 5 }), fc.nat({ max: MAX })), { minLength: 1, maxLength: 12 })
      .filter((list) => list.some((weight) => weight > 0));
    fc.assert(
      fc.property(fc.oneof(fc.nat({ max: 200 }), fc.nat({ max: MAX })), weights, (total, list) => {
        const parts = minors(php(total).split(list)).map(BigInt);
        expect(parts).toHaveLength(list.length);
        expect(parts.reduce((a, b) => a + b, 0n)).toBe(BigInt(total));

        const weightSum = list.reduce((a, b) => a + BigInt(b), 0n);
        const shares = list.map((weight, index) => {
          const exact = BigInt(total) * BigInt(weight);
          return {
            extra: (parts[index] ?? -1n) - exact / weightSum,
            remainder: exact % weightSum,
            index,
          };
        });
        // Best claim first; then the extras must be 1, 1, ..., 0, 0.
        shares.sort((a, b) =>
          a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
        );
        const leftover = shares.reduce((count, share) => count + share.extra, 0n);
        expect(shares.map((share) => share.extra)).toEqual(
          shares.map((_, position) => (BigInt(position) < leftover ? 1n : 0n)),
        );
      }),
    );
  });

  it.each([[[]], [[0, 0]], [[2, -1]]])('refuses weights %j, even for a zero total', (weights) => {
    expect(errorCode(() => php(100).split(weights))).toBe('invalid_weights');
    expect(errorCode(() => php(0).split(weights))).toBe('invalid_weights');
  });
});

describe('refunds mirror sales', () => {
  it('reverses rounding and splitting exactly, for any amount', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000_000 }),
        fc.nat({ max: 20_000 }),
        fc.integer({ min: 1, max: 10_000 }),
        fc.array(fc.integer({ min: 1, max: 9 }), { minLength: 1, maxLength: 6 }),
        (amount, numerator, denominator, weights) => {
          const sale = php(amount);
          const refund = sale.negate();
          const pairs: [Money, Money][] = [
            [sale.scale(numerator, denominator), refund.scale(numerator, denominator)],
          ];
          const refundParts = refund.split(weights);
          sale.split(weights).forEach((part, index) => {
            pairs.push([part, refundParts[index] ?? php(MAX)]);
          });
          for (const [sold, refunded] of pairs) expect(sold.add(refunded).minor).toBe(0);
        },
      ),
    );
  });

  it('gives plain zero, never negative zero, for a refund of nothing', () => {
    expect(php(0).negate().minor).toBe(0);
    expect(php(-1).scale(1, 3).minor).toBe(0);
  });
});

describe('only safe integers', () => {
  it.each([0.5, 83.33, NaN, Infinity, MAX + 1, -MAX - 1, 2n ** 53n, -(2n ** 53n)])(
    'refuses %s as an amount',
    (minor) => {
      expect(errorCode(() => php(minor))).toBe('not_safe_integer');
    },
  );

  it('accepts both limits, as number or bigint', () => {
    expect([php(MAX).minor, php(-MAX).minor, php(BigInt(MAX)).minor]).toEqual([MAX, -MAX, MAX]);
  });

  it.each<[string, () => Money]>([
    ['add', () => php(MAX).add(php(1))],
    ['subtract', () => php(-MAX).subtract(php(1))],
    ['sum', () => Money.sum([php(MAX), php(1)], 'PHP')],
    ['scale', () => php(MAX).scale(2, 1)],
  ])('refuses a result beyond the limit: %s', (_name, action) => {
    expect(errorCode(action)).toBe('not_safe_integer');
  });

  it('refuses a fractional factor or weight and a zero denominator', () => {
    expect(() => php(100).scale(0.5, 1)).toThrow(DomainError);
    expect(() => php(100).scale(1, 1.5)).toThrow(DomainError);
    expect(() => php(100).split([0.5, 0.5])).toThrow(DomainError);
    expect(errorCode(() => php(100).scale(1, 0))).toBe('invalid_denominator');
    expect(errorCode(() => divideHalfUp(1n, 0n))).toBe('invalid_denominator');
  });
});

describe('currency', () => {
  const usd = Money.of(100, 'USD');

  it.each<[string, () => unknown]>([
    ['add', () => php(100).add(usd)],
    ['subtract', () => php(100).subtract(usd)],
    ['compare', () => php(100).compare(usd)],
    ['sum of mixed amounts', () => Money.sum([php(100), usd], 'PHP')],
    ['sum into another currency', () => Money.sum([usd], 'PHP')],
    ['add of zero', () => php(100).add(Money.of(0, 'USD'))],
  ])('refuses mixed currencies: %s', (_name, action) => {
    expect(errorCode(action)).toBe('currency_mismatch');
  });

  it('is kept by every operation', () => {
    const results = [
      usd.add(usd),
      usd.subtract(usd),
      usd.negate(),
      usd.scale(1, 3),
      ...usd.split([1, 2]),
      Money.sum([], 'USD'),
    ];
    expect(results.map((result) => result.currency)).toEqual(results.map(() => 'USD'));
  });

  it.each(['', 'PH', 'PESO', '₱'])('refuses %j as a currency code', (currency) => {
    expect(errorCode(() => Money.of(1, currency))).toBe('invalid_currency');
  });
});

describe('arithmetic and immutability', () => {
  it('adds, subtracts, sums and orders amounts', () => {
    expect(php(250).add(php(-100)).minor).toBe(150);
    expect(php(100).subtract(php(250)).minor).toBe(-150);
    expect(Money.sum([php(83), php(84), php(133)], 'PHP').minor).toBe(300);
    expect(Money.sum([], 'PHP').minor).toBe(0);
    expect([100, 99, 101].map((other) => Math.sign(php(100).compare(php(other))))).toEqual([
      0, 1, -1,
    ]);
  });

  it('cannot be changed, by an operation or by assignment', () => {
    const price = php(100);
    price.add(php(1));
    price.negate();
    price.scale(1, 2);
    price.split([1, 1]);
    expect(Reflect.set(price, 'minor', 1)).toBe(false);
    expect(Reflect.set(price, 'currency', 'USD')).toBe(false);
    expect([price.minor, price.currency]).toEqual([100, 'PHP']);
  });
});
