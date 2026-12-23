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
