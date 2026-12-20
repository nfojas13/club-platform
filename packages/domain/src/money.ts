import { DomainError } from './errors.js';
import { divideHalfUp, splitLargestRemainder, toBigInt, type ExactInteger } from './rounding.js';

const MAX_MINOR = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * An immutable amount in minor units (centavos). It is negative for refunds and debts.
 * Every result is checked: one outside the safe integer range throws `not_safe_integer`.
 */
export class Money {
  private constructor(
    readonly minor: number,
    readonly currency: string,
  ) {
    Object.freeze(this);
  }

  /** Checks only that the currency looks like an ISO 4217 code, not that the code is in use. */
  static of(minor: ExactInteger, currency: string): Money {
    const exact = toBigInt(minor);
    if (exact > MAX_MINOR || exact < -MAX_MINOR) {
      throw new DomainError('not_safe_integer', 'the amount is outside the safe integer range');
    }
    if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
      throw new DomainError('invalid_currency', 'expected three capital letters');
    }
    return new Money(Number(exact), currency);
  }

  /** The currency is a parameter so that an empty list has a total too. */
  static sum(amounts: readonly Money[], currency: string): Money {
    const zero = Money.of(0, currency);
    return Money.of(
      amounts.reduce((total, amount) => total + zero.sameCurrency(amount), 0n),
      currency,
    );
  }

  add(other: Money): Money {
    return Money.of(BigInt(this.minor) + this.sameCurrency(other), this.currency);
  }

  subtract(other: Money): Money {
    return Money.of(BigInt(this.minor) - this.sameCurrency(other), this.currency);
  }

  negate(): Money {
    return Money.of(-BigInt(this.minor), this.currency);
  }

  /** Negative when this is less than `other`, 0 when equal, positive when greater. */
  compare(other: Money): number {
    return Number(BigInt(this.minor) - this.sameCurrency(other));
  }

  /**
   * This amount x numerator / denominator, rounded half up once. For example, 12% is
   * `scale(1200, 10000)`. Combine several factors into one call, so that nothing is rounded twice.
   */
  scale(numerator: ExactInteger, denominator: ExactInteger): Money {
    return Money.of(
      divideHalfUp(BigInt(this.minor) * toBigInt(numerator), denominator),
      this.currency,
    );
  }

  /**
   * Splits in proportion to the weights by largest remainder; the parts always add up to this
   * amount and keep the order of the weights. On a tie the earlier part gets the extra centavo.
   * A zero weight gets 0. Without a positive weight it throws, even when this amount is 0.
   */
  split(weights: readonly ExactInteger[]): Money[] {
    return splitLargestRemainder(BigInt(this.minor), weights).map((part) =>
      Money.of(part, this.currency),
    );
  }

  private sameCurrency(other: Money): bigint {
    // A plain object, for example from JSON, has not been checked by Money.of.
    if (!(other instanceof Money)) {
      throw new DomainError('invalid_money', 'expected an amount made by Money.of');
    }
    if (other.currency !== this.currency) {
      throw new DomainError('currency_mismatch', `${this.currency} and ${other.currency}`);
    }
    return BigInt(other.minor);
  }
}
