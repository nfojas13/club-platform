import { describe, expect, it } from 'vitest';
import { validEnv } from '../../../test/helpers.js';
import { ConfigError, EXAMPLE_IDEMPOTENCY_HMAC_KEY, loadConfig } from './config.js';
import { inspect } from 'node:util';

const good = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 + 1)).toString('base64');
const problemsOf = (env: Record<string, string | undefined>): string[] => {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return [...err.problems];
    throw err;
  }
  return [];
};

describe('IDEMPOTENCY_HMAC_KEY', () => {
  it('is optional outside production and wrapped as a secret', () => {
    expect(loadConfig(validEnv).idempotencyHmacKey).toBeUndefined();
    const config = loadConfig({ ...validEnv, IDEMPOTENCY_HMAC_KEY: good });
    expect(config.idempotencyHmacKey?.reveal()).toBe(good);
    expect(inspect(config)).not.toContain(good);
    expect(JSON.stringify(config)).not.toContain(good);
  });
  it.each([
    ['too short', Buffer.alloc(16, 1).toString('base64')],
    ['one repeated byte', Buffer.alloc(32, 1).toString('base64')],
    ['not base64', '!'.repeat(50)],
  ])('refuses a weak key: %s, naming the variable and not the value', (_n, value) => {
    const problems = problemsOf({ ...validEnv, IDEMPOTENCY_HMAC_KEY: value });
    expect(problems.join()).toContain('IDEMPOTENCY_HMAC_KEY');
    expect(problems.join()).not.toContain(value);
  });
  it('is required in production, and the example value is refused there', () => {
    const prod = { ...validEnv, NODE_ENV: 'production' };
    expect(problemsOf(prod).join()).toContain('IDEMPOTENCY_HMAC_KEY: is required');
    expect(
      problemsOf({ ...prod, IDEMPOTENCY_HMAC_KEY: EXAMPLE_IDEMPOTENCY_HMAC_KEY }).join(),
    ).toContain('must not be the example value');
  });
  it.each([
    ['without padding', EXAMPLE_IDEMPOTENCY_HMAC_KEY.replace(/=+$/, '')],
    ['with one padding character', EXAMPLE_IDEMPOTENCY_HMAC_KEY.replace(/=+$/, '') + '='],
    ['with too much padding', EXAMPLE_IDEMPOTENCY_HMAC_KEY.replace(/=+$/, '') + '=='],
  ])('refuses the example key in production when it is written %s', (_n, value) => {
    const problems = problemsOf({
      ...validEnv,
      NODE_ENV: 'production',
      IDEMPOTENCY_HMAC_KEY: value,
    });
    // Padding variants either decode to the example or are refused as malformed: never accepted.
    expect(problems.join()).toMatch(
      /IDEMPOTENCY_HMAC_KEY: (must not be the example value|must be base64)/,
    );
  });
  it('refuses a key of printable text in production, even when it is long', () => {
    const text = Buffer.from('abcdefghijklmnopqrstuvwxyz0123456789ABCDEF').toString('base64');
    expect(
      problemsOf({ ...validEnv, NODE_ENV: 'production', IDEMPOTENCY_HMAC_KEY: text }).join(),
    ).toContain('must be random bytes, not text');
  });
  it('the example value works outside production', () => {
    expect(
      loadConfig({ ...validEnv, IDEMPOTENCY_HMAC_KEY: EXAMPLE_IDEMPOTENCY_HMAC_KEY })
        .idempotencyHmacKey,
    ).toBeDefined();
  });
});
