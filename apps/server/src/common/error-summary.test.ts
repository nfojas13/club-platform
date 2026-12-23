import { describe, expect, it } from 'vitest';
import { summarizeError } from './error-summary.js';

describe('summarizeError', () => {
  it.each([
    [new Error('password=hunter2 in SELECT 1'), 'Error'],
    [new TypeError('x'), 'TypeError'],
    [Object.assign(new Error('x'), { code: '23505' }), 'Error:23505'],
    [Object.assign(new Error('x'), { name: 'Boom', code: 'ECONNRESET' }), 'Boom:ECONNRESET'],
    [Object.assign(new Error('x'), { code: 'has spaces and SQL; DROP' }), 'Error'],
    [Object.assign(new Error('x'), { code: 42 }), 'Error'],
    [Object.assign(new Error('x'), { name: 'a name; with SQL' }), 'Error'],
    ['apiKey=abc', 'NonErrorThrown'],
    [null, 'NonErrorThrown'],
    [undefined, 'NonErrorThrown'],
  ])('%s -> %s', (err, expected) => {
    expect(summarizeError(err)).toBe(expected);
  });

  it('never exceeds what the column accepts', () => {
    const long = Object.assign(new Error('x'), { name: 'A'.repeat(64), code: 'B'.repeat(40) });
    expect(summarizeError(long).length).toBeLessThanOrEqual(300);
  });
});
