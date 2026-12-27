import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { FAKE_SECRET, validEnv } from '../../../test/helpers.js';
import { ConfigError, loadConfig } from './config.js';

function failureOf(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw err;
  }
  throw new Error('expected loadConfig to fail');
}

describe('loadConfig', () => {
  it('uses safe defaults: 127.0.0.1, port 3000, info', () => {
    const config = loadConfig(validEnv);
    expect(config).toMatchObject({
      host: '127.0.0.1',
      port: 3000,
      logLevel: 'info',
      nodeEnv: 'development',
      shutdownTimeoutMs: 10_000,
      shutdownGraceMs: 1000,
    });
  });

  it('reads API_PORT and a HOST override', () => {
    const config = loadConfig({ ...validEnv, API_PORT: '8080', HOST: '0.0.0.0' });
    expect(config.port).toBe(8080);
    expect(config.host).toBe('0.0.0.0');
  });

  it('treats an empty value like a missing one', () => {
    const config = loadConfig({ ...validEnv, API_PORT: '', HOST: '' });
    expect(config.port).toBe(3000);
    expect(config.host).toBe('127.0.0.1');
  });

  it.each(['0', '65536', 'abc', '80.5', '-1', '3000 '])('refuses API_PORT=%j', (port) => {
    const error = failureOf({ ...validEnv, API_PORT: port });
    expect(error.problems).toEqual(['API_PORT: must be a whole number from 1 to 65535']);
  });

  it('reports every problem at once and names the missing variables', () => {
    const error = failureOf({});
    expect(error.problems).toEqual([
      'DATABASE_URL: is required but not set',
      'REDIS_URL: is required but not set',
    ]);
    expect(error.message).toContain('Invalid configuration:');
  });

  it('refuses a URL of the wrong kind without printing it', () => {
    const wrong = `mysql://admin:${FAKE_SECRET}@db/club`;
    const error = failureOf({ ...validEnv, DATABASE_URL: wrong });
    expect(error.problems).toEqual(['DATABASE_URL: must be a postgres:// or postgresql:// URL']);
    expect(error.message).not.toContain(FAKE_SECRET);
  });

  it('refuses text that is not a URL without printing it', () => {
    const error = failureOf({ ...validEnv, REDIS_URL: FAKE_SECRET });
    expect(error.problems).toEqual(['REDIS_URL: must be a redis:// or rediss:// URL']);
    expect(error.message).not.toContain(FAKE_SECRET);
  });

  it.each([
    ['NODE_ENV', FAKE_SECRET],
    ['LOG_LEVEL', FAKE_SECRET],
    ['HOST', `${FAKE_SECRET}!`],
    ['API_PORT', FAKE_SECRET],
    ['SHUTDOWN_TIMEOUT_MS', FAKE_SECRET],
    ['SHUTDOWN_GRACE_MS', FAKE_SECRET],
  ])('never prints a bad value of %s', (name, value) => {
    const error = failureOf({ ...validEnv, [name]: value });
    expect(error.problems).toHaveLength(1);
    expect(error.message).not.toContain(FAKE_SECRET);
  });

  it('never prints a secret that is valid, in any form of output', () => {
    const config = loadConfig(validEnv);
    for (const text of [
      JSON.stringify(config),
      String(config.databaseUrl),
      `${config.redisUrl.toString()}`,
      inspect(config, { depth: 5 }),
    ]) {
      expect(text).not.toContain(FAKE_SECRET);
    }
    expect(config.databaseUrl.reveal()).toBe(validEnv.DATABASE_URL);
  });

  describe('SHUTDOWN_GRACE_MS', () => {
    it('is refused when it is not less than SHUTDOWN_TIMEOUT_MS, without echoing values', () => {
      for (const [grace, timeout] of [
        ['5000', '5000'],
        ['9000', '5000'],
        ['1500', '1000'],
      ]) {
        const error = failureOf({
          ...validEnv,
          SHUTDOWN_GRACE_MS: grace,
          SHUTDOWN_TIMEOUT_MS: timeout,
        });
        expect(error.problems).toEqual([
          'SHUTDOWN_GRACE_MS: must be less than SHUTDOWN_TIMEOUT_MS',
        ]);
        expect(error.message).not.toContain(grace + '0');
      }
    });

    it('accepts a value below the timeout', () => {
      const config = loadConfig({
        ...validEnv,
        SHUTDOWN_GRACE_MS: '999',
        SHUTDOWN_TIMEOUT_MS: '1000',
      });
      expect(config.shutdownGraceMs).toBe(999);
    });

    it('defaults to 1000 with the default timeout', () => {
      expect(loadConfig(validEnv).shutdownGraceMs).toBe(1000);
    });

    it('has a default that is always safe: SHUTDOWN_TIMEOUT_MS=1000 alone gives 500', () => {
      const config = loadConfig({ ...validEnv, SHUTDOWN_TIMEOUT_MS: '1000' });
      expect(config).toMatchObject({ shutdownTimeoutMs: 1000, shutdownGraceMs: 500 });
    });

    it('allows 0', () => {
      expect(loadConfig({ ...validEnv, SHUTDOWN_GRACE_MS: '0' }).shutdownGraceMs).toBe(0);
    });
  });
});

describe('admin credentials in production', () => {
  it.each([
    'POSTGRES_SUPERUSER',
    'POSTGRES_SUPERUSER_PASSWORD',
    'MIGRATION_DATABASE_URL',
    'MIGRATOR_DB_PASSWORD',
  ])('refuses to start with %s, and never prints its value', (name) => {
    const error = failureOf({ ...validEnv, NODE_ENV: 'production', [name]: FAKE_SECRET });
    expect(error.problems).toContain(
      `${name}: must not be set for the API or the worker in production`,
    );
    expect(error.message).not.toContain(FAKE_SECRET);
  });
});
