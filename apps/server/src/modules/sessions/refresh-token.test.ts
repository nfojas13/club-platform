import { describe, expect, it } from 'vitest';
import { generateRefreshToken, hashRefreshToken, isRefreshTokenShape } from './refresh-token.js';

describe('refresh token', () => {
  it('is 256 random bits as 43 base64url characters, different every time', () => {
    const a = generateRefreshToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a, 'base64url')).toHaveLength(32);
    expect(generateRefreshToken()).not.toBe(a);
  });

  it('is stored as lower-case SHA-256 hex, the form the database CHECK wants', () => {
    expect(hashRefreshToken('x')).toBe(
      '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881',
    );
    expect(hashRefreshToken(generateRefreshToken())).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses values that cannot be a token without touching the database', () => {
    for (const bad of [
      '',
      'a'.repeat(42),
      'a'.repeat(44),
      `${'a'.repeat(42)}=`,
      ' '.repeat(43),
      5,
      null,
      undefined,
    ]) {
      expect(isRefreshTokenShape(bad)).toBe(false);
    }
    expect(isRefreshTokenShape(generateRefreshToken())).toBe(true);
  });
});
