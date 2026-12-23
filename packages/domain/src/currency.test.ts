import { describe, expect, it } from 'vitest';
import { isIsoCurrencyCode } from './currency.js';

describe('isIsoCurrencyCode', () => {
  it('accepts codes in use and refuses other three-letter words', () => {
    for (const code of ['PHP', 'USD', 'EUR', 'JPY']) expect(isIsoCurrencyCode(code)).toBe(true);
    for (const code of ['ABC', 'php', 'XXX', '', 'PHPX']) {
      expect(isIsoCurrencyCode(code)).toBe(false);
    }
  });
});
