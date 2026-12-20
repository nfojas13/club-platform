import { DomainError } from './errors.js';

/** A bigint, or a number in the safe integer range. Other numbers are refused at run time. */
export type ExactInteger = number | bigint;

/**
 * Only an unsafe final value is caught. A number calculation that went through an unsafe value and
 * came back, such as (MAX_SAFE_INTEGER + 2) - 2, may be wrong unnoticed, so calculate intermediate
 * products in bigint.
 */
export function toBigInt(value: ExactInteger): bigint {
  if (typeof value === 'bigint') return value;
  if (!Number.isSafeInteger(value)) {
    throw new DomainError('not_safe_integer', 'expected a bigint or a safe integer');
  }
  return BigInt(value);
}

const magnitude = (value: bigint) => (value < 0n ? -value : value);

/**
 * Rounds numerator / denominator to the nearest integer. Halves go away from zero, so
 * divideHalfUp(-n, d) = -divideHalfUp(n, d). The denominator must be positive.
 */
export function divideHalfUp(numerator: ExactInteger, denominator: ExactInteger): bigint {
  const n = toBigInt(numerator);
  const d = toBigInt(denominator);
  if (d <= 0n) throw new DomainError('invalid_denominator', 'the denominator must be positive');
  const rounded = (2n * magnitude(n) + d) / (2n * d);
  return n < 0n ? -rounded : rounded;
}

/** See Money.split, which is the public way to use this. */
export function splitLargestRemainder(total: bigint, weights: readonly ExactInteger[]): bigint[] {
  const exactWeights = weights.map(toBigInt);
  const weightSum = exactWeights.reduce((sum, weight) => sum + weight, 0n);
  if (exactWeights.some((weight) => weight < 0n) || weightSum === 0n) {
    throw new DomainError(
      'invalid_weights',
      'weights must be 0 or more, with at least one above 0',
    );
  }

  const size = magnitude(total);
  const shares = exactWeights.map((weight, index) => ({
    index,
    part: (size * weight) / weightSum,
    remainder: (size * weight) % weightSum,
  }));
  // Fewer units are left than there are shares with a remainder, so a zero weight never gets one.
  let left = shares.reduce((rest, share) => rest - share.part, size);
  const byRemainder = shares.toSorted((a, b) =>
    a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
  );
  for (const share of byRemainder) {
    if (left === 0n) break;
    share.part += 1n;
    left -= 1n;
  }
  return shares.map(({ part }) => (total < 0n ? -part : part));
}
