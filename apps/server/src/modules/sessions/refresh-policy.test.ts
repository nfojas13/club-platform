import { describe, expect, it } from 'vitest';
import { decideRetiredToken, type RetiredTokenFacts } from './refresh-policy.js';

const base: RetiredTokenFacts = {
  revoked: false,
  live: true,
  operatorActive: true,
  appMatches: true,
  isLatest: true,
  withinGrace: true,
};

describe('decideRetiredToken (grace rule)', () => {
  it('accepts the most recent retired token inside the window, once', () => {
    expect(decideRetiredToken(base)).toBe('grace');
  });

  it('treats an older retired token as reuse', () => {
    expect(decideRetiredToken({ ...base, isLatest: false })).toBe('reuse');
  });

  it('treats a retired token outside the window as reuse', () => {
    expect(decideRetiredToken({ ...base, withinGrace: false })).toBe('reuse');
  });

  it.each([
    ['revoked', { revoked: true }],
    ['expired', { live: false }],
    ['disabled operator', { operatorActive: false }],
    ['other route', { appMatches: false }],
  ] as const)('has nothing to protect or accept when the family is %s', (_, change) => {
    expect(decideRetiredToken({ ...base, ...change })).toBe('invalid');
    expect(decideRetiredToken({ ...base, ...change, isLatest: false, withinGrace: false })).toBe(
      'invalid',
    );
  });
});
