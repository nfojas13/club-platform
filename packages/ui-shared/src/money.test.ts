/// <reference types="node" />
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CURRENCIES, formatMoney } from './money.js';

const php = (amountMinor: number) => formatMoney({ amountMinor, currency: 'PHP' });

describe('formatMoney', () => {
  it.each([
    [0, '₱0.00'],
    [-0, '₱0.00'],
    [5, '₱0.05'],
    [-5, '-₱0.05'],
    [99, '₱0.99'],
    [100, '₱1.00'],
    [123450, '₱1,234.50'],
    [-100000000, '-₱1,000,000.00'],
    [Number.MAX_SAFE_INTEGER, '₱90,071,992,547,409.91'],
    [-Number.MAX_SAFE_INTEGER, '-₱90,071,992,547,409.91'],
  ])('%s centavos is %s', (amount, text) => {
    expect(php(amount)).toBe(text);
  });

  it('can leave out the symbol', () => {
    expect(formatMoney({ amountMinor: -250, currency: 'PHP' }, { symbol: false })).toBe('-2.50');
  });

  it.each([1.5, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('refuses %s', (amount) => {
    expect(() => php(amount)).toThrow(RangeError);
  });

  it('refuses an amount that is not a number', () => {
    expect(() => php('100' as unknown as number)).toThrow(RangeError);
  });

  it.each(['USD', 'php', 'toString', ''])('refuses the currency %j', (currency) => {
    expect(() => formatMoney({ amountMinor: 1, currency })).toThrow(RangeError);
  });

  it('lists the same currencies and decimals as packages/domain', () => {
    // Read as text: ui-shared may not import domain.
    const source = readFileSync(
      path.join(import.meta.dirname, '../../domain/src/currency.ts'),
      'utf8',
    );
    const list = /SUPPORTED_CURRENCIES = Object\.freeze\(\{([\s\S]*?)\n\}\);/.exec(source)?.[1];
    const domain = [...(list ?? '').matchAll(/([A-Z]{3}):[^\n]*?decimals: (\d+)/g)].map(
      ([, code, decimals]) => [code, Number(decimals)],
    );
    // A line the pattern cannot read must not pass unnoticed.
    expect(domain).toHaveLength((list?.match(/[A-Z]{3}:/g) ?? []).length);
    expect(domain.length).toBeGreaterThan(0);
    expect(Object.entries(CURRENCIES).map(([code, c]) => [code, c.decimals])).toEqual(domain);
  });
});
