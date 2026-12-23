import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../common/config/config.js';
import { loadAuthConfig } from './auth.config.js';

const A = 'Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa';
const B = 'Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb';
const ok = { AUTH_JWT_SIGNING_KEY: A, AUTH_IDENTIFIER_HMAC_KEY: B };

const problems = (env: Record<string, string>): string => {
  try {
    loadAuthConfig(env);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).message;
  }
  return '';
};

describe('loadAuthConfig', () => {
  it('has the proposed defaults', () => {
    const c = loadAuthConfig(ok);
    expect(c.throttle).toEqual({
      pairMaxFailures: 5,
      pairWindowSeconds: 900,
      pairBaseWaitSeconds: 30,
      pairMaxWaitSeconds: 900,
      userMaxFailures: 50,
      userWindowSeconds: 3600,
      ipMaxFailures: 200,
      ipWindowSeconds: 900,
      ipRefuseFailures: 1000,
      delayMs: 5000,
    });
    expect(c.argon2).toEqual({ memoryKib: 65536, timeCost: 3, parallelism: 1 });
    expect(c.accessTokenTtlSeconds).toBe(900);
    expect(c.hashConcurrency).toBe(2);
    expect(c.rehashOnLogin).toBe(true);
  });

  it('fails when a key is missing, and names the variable without a value', () => {
    expect(problems({ AUTH_IDENTIFIER_HMAC_KEY: B })).toContain(
      'AUTH_JWT_SIGNING_KEY: is required',
    );
    expect(problems({ AUTH_JWT_SIGNING_KEY: A })).toContain(
      'AUTH_IDENTIFIER_HMAC_KEY: is required',
    );
  });

  it.each([
    ['short', 'abc123'],
    ['one character repeated', 'a'.repeat(64)],
    ['placeholder words', 'change-me-change-me-change-me-change-me-12345'],
    ['not base64', `${A.slice(0, 40)} !!!`],
  ])('refuses a weak key: %s, without printing it', (_name, weak) => {
    const message = problems({ ...ok, AUTH_JWT_SIGNING_KEY: weak });
    expect(message).toContain('AUTH_JWT_SIGNING_KEY');
    expect(message).not.toContain(weak);
  });

  it('refuses the same key for both purposes', () => {
    expect(problems({ AUTH_JWT_SIGNING_KEY: A, AUTH_IDENTIFIER_HMAC_KEY: A })).toContain(
      'must differ',
    );
  });

  it('refuses weak Argon2 settings and an inconsistent throttle', () => {
    expect(problems({ ...ok, AUTH_ARGON2_MEMORY_KIB: '4096' })).toContain('AUTH_ARGON2_MEMORY_KIB');
    expect(problems({ ...ok, AUTH_ARGON2_TIME_COST: '1' })).toContain('AUTH_ARGON2_TIME_COST');
    expect(problems({ ...ok, AUTH_LOGIN_PAIR_WINDOW_SECONDS: '600' })).toContain(
      'AUTH_LOGIN_PAIR_WINDOW_SECONDS',
    );
    expect(problems({ ...ok, AUTH_LOGIN_PAIR_BASE_WAIT_SECONDS: '1000' })).toContain(
      'AUTH_LOGIN_PAIR_MAX_WAIT_SECONDS',
    );
  });
});

describe('loadAuthConfig: proxy and key patterns', () => {
  it('refuses a patterned key such as the alphabet written twice', () => {
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    expect(problems({ ...ok, AUTH_JWT_SIGNING_KEY: alphabet })).toContain('AUTH_JWT_SIGNING_KEY');
    expect(problems({ ...ok, AUTH_JWT_SIGNING_KEY: A.slice(0, 22).repeat(3) })).toContain(
      'AUTH_JWT_SIGNING_KEY',
    );
  });

  it('uses the peer address unless TRUST_PROXY says otherwise', () => {
    expect(loadAuthConfig(ok).trustProxy).toBe(false);
    expect(loadAuthConfig({ ...ok, TRUST_PROXY: '1' }).trustProxy).toBe(1);
    expect(problems({ ...ok, TRUST_PROXY: 'true' })).toContain('TRUST_PROXY');
  });

  it('fails closed in production when TRUST_PROXY is not stated', () => {
    expect(problems({ ...ok, NODE_ENV: 'production' })).toContain('TRUST_PROXY: must be set');
    expect(problems({ ...ok, NODE_ENV: 'production', TRUST_PROXY: '' })).toContain('TRUST_PROXY');
    expect(problems({ ...ok, NODE_ENV: 'production', TRUST_PROXY: 'false' })).toBe('');
    expect(problems({ ...ok, NODE_ENV: 'production', TRUST_PROXY: '2' })).toBe('');
  });

  describe('sessions (P1-15)', () => {
    it('starts with the two keys only: the cookie origins are empty, grace 5 s web and 10 s mobile, 5 s between rotations', () => {
      expect(loadAuthConfig(ok).sessions).toEqual({
        allowedOrigins: [],
        graceSeconds: { manager_web: 5, manager_mobile: 10 },
        minRotationSeconds: 5,
      });
    });

    it('reads the origins as a comma list and the window per app', () => {
      const c = loadAuthConfig({
        ...ok,
        AUTH_ALLOWED_ORIGINS: 'https://manager.example.com, http://localhost:5173',
        AUTH_REFRESH_GRACE_WEB_SECONDS: '0',
        AUTH_REFRESH_GRACE_MOBILE_SECONDS: '30',
        AUTH_REFRESH_MIN_ROTATION_SECONDS: '0',
      });
      expect(c.sessions).toEqual({
        allowedOrigins: ['https://manager.example.com', 'http://localhost:5173'],
        graceSeconds: { manager_web: 0, manager_mobile: 30 },
        minRotationSeconds: 0,
      });
    });

    it.each([
      ['AUTH_ALLOWED_ORIGINS', 'https://a.example.com/path'],
      ['AUTH_ALLOWED_ORIGINS', 'not a url'],
      ['AUTH_REFRESH_GRACE_WEB_SECONDS', '31'],
      ['AUTH_REFRESH_GRACE_MOBILE_SECONDS', '-1'],
      ['AUTH_REFRESH_MIN_ROTATION_SECONDS', '3601'],
    ])('refuses %s=%s and names the variable without the value', (name, value) => {
      const message = problems({ ...ok, [name]: value });
      expect(message).toContain(name);
      expect(message).not.toContain(value);
    });
  });
});
