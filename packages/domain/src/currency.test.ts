import { describe, expect, it } from 'vitest';
import { SUPPORTED_CURRENCIES, isIsoCurrencyCode, isSupportedCurrency } from './currency.js';

describe('isIsoCurrencyCode', () => {
  it('accepts codes in use and refuses other three-letter words', () => {
    for (const code of ['PHP', 'USD', 'EUR', 'JPY']) expect(isIsoCurrencyCode(code)).toBe(true);
    for (const code of ['ABC', 'php', 'XXX', '', 'PHPX']) {
      expect(isIsoCurrencyCode(code)).toBe(false);
    }
  });
});

describe('supported currencies', () => {
  it('is PHP only, with 2 decimals', () => {
    expect(SUPPORTED_CURRENCIES).toEqual({ PHP: { decimals: 2 } });
    expect(isSupportedCurrency('PHP')).toBe(true);
  });

  it('refuses everything else, other ISO codes and object properties included', () => {
    for (const code of ['USD', 'EUR', 'JPY', 'php', ' PHP', '', 'toString', '__proto__']) {
      expect(isSupportedCurrency(code)).toBe(false);
    }
  });
});
