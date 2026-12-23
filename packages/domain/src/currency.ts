const ISO_4217: ReadonlySet<string> = new Set(Intl.supportedValuesOf('currency'));

/**
 * True for an upper-case currency code that the runtime's `Intl` data lists. That list is close to
 * ISO 4217 but not equal to it: it includes some withdrawn codes and lacks some newer ones, and it
 * changes with the runtime. For whatever first stores the organization's currency (setup, seed); it
 * cannot be changed afterwards.
 */
export function isIsoCurrencyCode(code: string): boolean {
  return ISO_4217.has(code);
}

/**
 * The currencies an organization can be set up with, each with the number of decimals of its minor
 * unit (money is an integer number of minor units). The human decides the list: PHP only for now.
 * This, not `isIsoCurrencyCode`, is what first-run setup accepts. The choice is permanent (ADR
 * 0017). Code that formats or parses amounts reads the decimals from here, never assumes 2.
 */
export const SUPPORTED_CURRENCIES = Object.freeze({
  PHP: Object.freeze({ decimals: 2 }),
});

export type CurrencyCode = keyof typeof SUPPORTED_CURRENCIES;

/** True only for an upper-case code of the list. */
export function isSupportedCurrency(code: string): code is CurrencyCode {
  return Object.hasOwn(SUPPORTED_CURRENCIES, code);
}
