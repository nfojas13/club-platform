import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DomainError, type DomainErrorCode } from './errors.js';
import { Money } from './money.js';

const MAX = Number.MAX_SAFE_INTEGER;
const php = (minor: number | bigint) => Money.of(minor, 'PHP');
const minors = (amounts: Money[]) => amounts.map(({ minor }) => minor);
const safeInteger = fc.maxSafeInteger();

function expectCode(run: () => unknown, code: DomainErrorCode) {
  expect(run).toThrow(DomainError);
  expect(run).toThrow(expect.objectContaining({ code }));
}

describe('Money.of', () => {
  it('accepts safe integers and bigints in the same range', () => {
    expect(php(MAX).minor).toBe(MAX);
    expect(php(-MAX).minor).toBe(-MAX);
    expect(php(BigInt(MAX))).toEqual(php(MAX));
  });

  it.each([0.1, Number.NaN, Infinity, -Infinity, MAX + 1, -MAX - 1, BigInt(MAX) + 1n, '5', null])(
    'refuses %s',
    (value) => {
      expectCode(() => php(value as number), 'not_safe_integer');
    },
  );

  it.for(['', 'php', 'PH', 'PESO', 'PHP\n', undefined, ['PHP']])(
    'refuses the currency %j',
    (currency) => {
      expectCode(() => Money.of(1, currency as string), 'invalid_currency');
    },
  );

  it('cannot be changed or given a negative zero', () => {
    const amount = php(5);
    expect(() => Object.assign(amount, { minor: 6 })).toThrow(TypeError);
    expect(php(-0).minor).toBe(0);
    expect(php(0).negate().minor).toBe(0);
    expect(php(-1).scale(1, 10).minor).toBe(0);
    expect(minors(php(-1).split([1, 1]))).toEqual([-1, 0]);
  });
});

describe('arithmetic', () => {
  it('adds, subtracts, negates and compares', () => {
    expect(php(500).add(php(25))).toEqual(php(525));
    expect(php(500).subtract(php(525))).toEqual(php(-25));
    expect(php(500).negate()).toEqual(php(-500));
    expect(php(1).compare(php(2))).toBeLessThan(0);
    expect(php(2).compare(php(2))).toBe(0);
    expect(php(3).compare(php(2))).toBeGreaterThan(0);
  });

  it('sums a list, including an empty one', () => {
    expect(Money.sum([php(1), php(2), php(-5)], 'PHP')).toEqual(php(-2));
    expect(Money.sum([], 'PHP')).toEqual(php(0));
    expect(Money.sum([php(MAX), php(1), php(-1)], 'PHP')).toEqual(php(MAX));
  });

  it('refuses mixed currencies', () => {
    const usd = Money.of(1, 'USD');
    expectCode(() => php(1).add(usd), 'currency_mismatch');
    expectCode(() => php(1).subtract(usd), 'currency_mismatch');
    expectCode(() => php(1).compare(usd), 'currency_mismatch');
    expectCode(() => Money.sum([php(1), usd], 'PHP'), 'currency_mismatch');
    expectCode(() => Money.sum([usd], 'PHP'), 'currency_mismatch');
  });

  it.for(['500', '', [], true, 1.5, null, 500])('refuses a lookalike with minor %j', (minor) => {
    const fake = { minor, currency: 'PHP' } as unknown as Money;
    expectCode(() => php(1).add(fake), 'invalid_money');
    expectCode(() => php(1).subtract(fake), 'invalid_money');
    expectCode(() => php(1).compare(fake), 'invalid_money');
    expectCode(() => Money.sum([fake], 'PHP'), 'invalid_money');
  });

  it('refuses a missing amount and does not repeat unchecked values in the message', () => {
    expectCode(() => php(1).add(null as unknown as Money), 'invalid_money');
    expectCode(() => php(1).add(undefined as unknown as Money), 'invalid_money');
    const fake = { minor: 1, currency: 'secret' } as unknown as Money;
    expect(() => php(1).add(fake)).not.toThrow(/secret/);
  });

  it('throws when a result leaves the safe range', () => {
    expectCode(() => php(MAX).add(php(1)), 'not_safe_integer');
    expectCode(() => php(-MAX).subtract(php(1)), 'not_safe_integer');
    expectCode(() => Money.sum([php(MAX), php(MAX)], 'PHP'), 'not_safe_integer');
    expectCode(() => php(MAX).scale(2, 1), 'not_safe_integer');
  });

  it('is exact for any two amounts, or throws', () => {
    fc.assert(
      fc.property(safeInteger, safeInteger, (a, b) => {
        const exact = BigInt(a) + BigInt(b);
        if (exact > MAX || exact < -MAX) expectCode(() => php(a).add(php(b)), 'not_safe_integer');
        else expect(BigInt(php(a).add(php(b)).minor)).toBe(exact);
      }),
    );
  });
});

describe('scale', () => {
  it('rounds half up once', () => {
    expect(php(12_345).scale(1200, 10_000)).toEqual(php(1481)); // 1481.4
    expect(php(50).scale(100, 10_000)).toEqual(php(1)); // 0.5
    expect(php(MAX).scale(600_000, 600_000)).toEqual(php(MAX));
  });

  it('mirrors sales in refunds', () => {
    fc.assert(
      fc.property(safeInteger, fc.nat(10_000), (minor, basisPoints) => {
        const sale = php(minor).scale(basisPoints, 10_000);
        expect(php(minor).negate().scale(basisPoints, 10_000)).toEqual(sale.negate());
      }),
    );
  });
});

describe('split', () => {
  it.each([
    [100, [1, 1, 1], [34, 33, 33]],
    [-100, [1, 1, 1], [-34, -33, -33]],
    [200, [1, 1, 1], [67, 67, 66]],
    [10, [1, 2, 4], [1, 3, 6]], // 1.43, 2.86, 5.71
    [10, [0, 1, 0, 2], [0, 3, 0, 7]],
    [0, [1, 2], [0, 0]],
    [7, [3], [7]],
  ])('splits %i by %j into %j', (total, weights, parts) => {
    expect(minors(php(total).split(weights))).toEqual(parts);
  });

  it.each([[[]], [[0, 0]], [[2, -1]]])('refuses the weights %j', (weights) => {
    expectCode(() => php(100).split(weights), 'invalid_weights');
    expectCode(() => php(0).split(weights), 'invalid_weights');
  });

  it('refuses a fractional weight', () => {
    expectCode(() => php(100).split([0.5, 0.5]), 'not_safe_integer');
  });

  it('adds up, stays within one centavo of the exact share and mirrors refunds', () => {
    const weightLists = fc
      .array(fc.oneof(fc.nat(5), fc.maxSafeNat()), { minLength: 1, maxLength: 20 })
      .filter((weights) => weights.some((weight) => weight > 0));
    fc.assert(
      fc.property(safeInteger, weightLists, (total, weights) => {
        const parts = php(total).split(weights);
        expect(Money.sum(parts, 'PHP')).toEqual(php(total));
        expect(php(total).negate().split(weights)).toEqual(parts.map((part) => part.negate()));

        const weightSum = weights.reduce((sum, weight) => sum + BigInt(weight), 0n);
        parts.forEach((part, i) => {
          const error = BigInt(part.minor) * weightSum - BigInt(total) * BigInt(weights[i] ?? 0);
          expect(error < weightSum && error > -weightSum).toBe(true);
          if (weights[i] === 0) expect(part.minor).toBe(0);
        });
      }),
    );
  });
});
