import type { Money } from '@club/contracts';

/**
 * How to show each supported currency. It must list the same codes and decimals as
 * `SUPPORTED_CURRENCIES` in packages/domain, which the UI may not import; money.test.ts fails
 * when they differ.
 */
export const CURRENCIES: Readonly<
  Record<string, { readonly decimals: number; readonly symbol: string }>
> = Object.freeze({
  PHP: Object.freeze({ decimals: 2, symbol: '₱' }),
});

export interface FormatMoneyOptions {
  /** False leaves out the currency symbol, for a table column that names it. Default true. */
  readonly symbol?: boolean;
}

/**
 * Formats an amount from the server, for example `₱1,234.50` or `-₱0.05`. It works on the digits
 * of the integer, so no floating point value is ever involved, and it does not use `Intl`, so web
 * and mobile print the same text. English and Filipino use the same separators.
 *
 * Throws RangeError for a fraction, an unsafe integer or an unsupported currency: a wrong amount
 * must never be shown.
 */
export function formatMoney(money: Money, options: FormatMoneyOptions = {}): string {
  const { amountMinor, currency } = money;
  if (!Number.isSafeInteger(amountMinor)) {
    throw new RangeError('amountMinor must be a safe integer');
  }
  const info = Object.hasOwn(CURRENCIES, currency) ? CURRENCIES[currency] : undefined;
  if (!info) throw new RangeError(`unsupported currency: ${currency}`);

  const digits = String(Math.abs(amountMinor)).padStart(info.decimals + 1, '0');
  const split = digits.length - info.decimals;
  const whole = digits.slice(0, split).replace(/\B(?=(\d{3})+$)/g, ',');
  const fraction = info.decimals > 0 ? `.${digits.slice(split)}` : '';
  const sign = amountMinor < 0 ? '-' : '';
  const symbol = (options.symbol ?? true) ? info.symbol : '';
  return `${sign}${symbol}${whole}${fraction}`;
}
