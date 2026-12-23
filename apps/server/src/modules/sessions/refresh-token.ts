import { createHash, randomBytes } from 'node:crypto';

/**
 * A refresh token is 256 bits from the operating system's CSPRNG, written as 43 base64url
 * characters. The database stores only `sha256(token text)` as 64 lower-case hex digits. The token
 * is high-entropy, so a fast hash is right (no salt or stretching needed), and the lookup is by the
 * hash, so a timing difference reveals nothing the caller could use: an attacker cannot choose
 * input that shares a prefix with a stored hash.
 */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function generateRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

/** False for anything that cannot be a token we issued. Such a value is refused without a lookup. */
export function isRefreshTokenShape(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_SHAPE.test(value);
}

export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}
