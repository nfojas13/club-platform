import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../common/config/config.js';
import { FAKE_SECRET, validEnv } from '../../test/helpers.js';
import { loadBootstrapConfig, loadMigrationConfig } from './config.js';

const PW_A = 'a'.repeat(16) + 'B1'.repeat(8);
const PW_M = 'm'.repeat(16) + 'C2'.repeat(8);
const PW_S = 's'.repeat(16) + 'D3'.repeat(8);

const env = {
  DATABASE_URL: `postgres://club_app:${PW_A}@127.0.0.1:5432/club_platform`,
  MIGRATION_DATABASE_URL: `postgres://club_migrator:${PW_M}@127.0.0.1:5432/club_platform`,
  POSTGRES_SUPERUSER_PASSWORD: PW_S,
};

function failure(run: () => unknown): string {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).message;
  }
  throw new Error('expected a ConfigError');
}

describe('database settings of the server', () => {
  it('has defaults for the pool and the transaction helper', () => {
    expect(loadConfig(validEnv).database).toEqual({
      poolMax: 10,
      idleTimeoutMs: 30000,
      connectionTimeoutMs: 5000,
      statementTimeoutMs: 30000,
      lockTimeoutMs: 5000,
      idleInTransactionTimeoutMs: 10000,
      transactionBudgetMs: 30000,
      transactionMaxAttempts: 4,
    });
  });

  it('reads the pool settings from the environment', () => {
    const config = loadConfig({
      ...validEnv,
      DB_POOL_MAX: '3',
      DB_TX_MAX_ATTEMPTS: '1',
      DB_STATEMENT_TIMEOUT_MS: '500',
    });
    expect(config.database).toMatchObject({
      poolMax: 3,
      transactionMaxAttempts: 1,
      statementTimeoutMs: 500,
    });
  });

  it.each([
    ['DB_POOL_MAX', '0'],
    ['DB_POOL_MAX', '101'],
    ['DB_TX_MAX_ATTEMPTS', '11'],
    ['DB_STATEMENT_TIMEOUT_MS', '5'],
    ['DB_CONNECT_TIMEOUT_MS', 'abc'],
  ])('refuses %s=%s without repeating the value', (name, value) => {
    const message = failure(() => loadConfig({ ...validEnv, [name]: value }));
    expect(message).toContain(`${name}: must be a whole number`);
  });
});

describe('loadMigrationConfig', () => {
  it('returns the migration URL as a secret and the application role name', () => {
    const config = loadMigrationConfig(env);
    expect(config.appRole).toBe('club_app');
    expect(config.lockTimeoutMs).toBe(60000);
    expect(String(config.migrationUrl)).toBe('[redacted]');
    expect(JSON.stringify(config)).not.toContain(PW_M);
    expect(config.migrationUrl.reveal()).toBe(env.MIGRATION_DATABASE_URL);
  });

  it('requires MIGRATION_DATABASE_URL, and a postgres URL', () => {
    expect(failure(() => loadMigrationConfig({ DATABASE_URL: env.DATABASE_URL }))).toContain(
      'MIGRATION_DATABASE_URL: is required but not set',
    );
    const message = failure(() =>
      loadMigrationConfig({ ...env, MIGRATION_DATABASE_URL: `redis://:${FAKE_SECRET}@h:1` }),
    );
    expect(message).toContain('MIGRATION_DATABASE_URL: must be a postgres:// or postgresql:// URL');
    expect(message).not.toContain(FAKE_SECRET);
  });

  it('refuses the same user for both URLs', () => {
    const message = failure(() =>
      loadMigrationConfig({ ...env, MIGRATION_DATABASE_URL: env.DATABASE_URL }),
    );
    expect(message).toContain('must use a different database user');
    expect(message).not.toContain(PW_A);
  });
});

describe('loadBootstrapConfig', () => {
  it('names the roles, passwords and database from the two URLs', () => {
    const config = loadBootstrapConfig(env);
    expect(config).toMatchObject({
      host: '127.0.0.1',
      port: 5432,
      database: 'club_platform',
      superuser: 'postgres',
    });
    expect(config.app.role).toBe('club_app');
    expect(config.app.password.reveal()).toBe(PW_A);
    expect(config.migrator.password.reveal()).toBe(PW_M);
    expect(JSON.stringify(config)).not.toContain(PW_A);
  });

  it('needs the superuser password', () => {
    expect(
      failure(() => loadBootstrapConfig({ ...env, POSTGRES_SUPERUSER_PASSWORD: '' })),
    ).toContain('POSTGRES_SUPERUSER_PASSWORD: is required but not set');
  });

  it.each([
    [
      'the superuser as application user',
      { DATABASE_URL: `postgres://postgres:${PW_A}@127.0.0.1:5432/club_platform` },
      'must not use the superuser',
    ],
    [
      'another database',
      { MIGRATION_DATABASE_URL: `postgres://club_migrator:${PW_M}@127.0.0.1:5432/other` },
      'same server and database',
    ],
    [
      'a different sslmode in the two URLs',
      {
        MIGRATION_DATABASE_URL: `postgres://club_migrator:${PW_M}@127.0.0.1:5432/club_platform?sslmode=verify-full`,
      },
      'same sslmode',
    ],
    [
      'another port',
      { MIGRATION_DATABASE_URL: `postgres://club_migrator:${PW_M}@127.0.0.1:5433/club_platform` },
      'same server and database',
    ],
    [
      'an upper case role',
      { DATABASE_URL: `postgres://Club_App:${PW_A}@127.0.0.1:5432/club_platform` },
      'lower case letters',
    ],
    [
      'a role with a quote',
      { DATABASE_URL: `postgres://a%22b:${PW_A}@127.0.0.1:5432/club_platform` },
      'lower case letters',
    ],
  ])('refuses %s', (_label, change, expected) => {
    const message = failure(() => loadBootstrapConfig({ ...env, ...change }));
    expect(message).toContain(expected);
    expect(message).not.toContain(PW_A);
    expect(message).not.toContain(PW_M);
  });
});

const HMAC_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 + 1)).toString('base64');

describe('production rules for database URLs', () => {
  // Production also needs the idempotency HMAC key (32 bytes, several distinct values).
  const production = { NODE_ENV: 'production', IDEMPOTENCY_HMAC_KEY: HMAC_KEY };
  const remote = (user: string, pw: string, query = '') =>
    `postgres://${user}:${pw}@db.example.com:5432/club_platform${query}`;

  it('refuses a remote host without verified TLS, for the server and for the commands', () => {
    const message = failure(() =>
      loadBootstrapConfig({
        ...env,
        ...production,
        DATABASE_URL: remote('club_app', PW_A),
        MIGRATION_DATABASE_URL: remote('club_migrator', PW_M),
      }),
    );
    expect(message).toContain('DATABASE_URL: in production must point to this machine');
    expect(
      failure(() =>
        loadMigrationConfig({
          ...env,
          ...production,
          MIGRATION_DATABASE_URL: remote('club_migrator', PW_M),
        }),
      ),
    ).toContain('MIGRATION_DATABASE_URL: in production');
    expect(
      failure(() =>
        loadConfig({ ...validEnv, ...production, DATABASE_URL: remote('club_app', PW_A) }),
      ),
    ).toContain('DATABASE_URL: in production');
  });

  it.each([
    remote('club_app', PW_A, '?sslmode=verify-full'),
    `postgres://club_app:${PW_A}@%2Fvar%2Frun%2Fpostgresql/club_platform`,
    `postgres://club_app:${PW_A}@[::1]:5432/club_platform`,
    `postgres://club_app:${PW_A}@127.0.0.1:5432/club_platform`,
  ])('accepts %s', (url) => {
    expect(() => loadConfig({ ...validEnv, ...production, DATABASE_URL: url })).not.toThrow();
  });

  it('does not apply the host rule outside production', () => {
    expect(() => loadConfig({ ...validEnv, DATABASE_URL: remote('club_app', PW_A) })).not.toThrow();
  });
});

describe('the server and the admin credentials', () => {
  it.each(['POSTGRES_SUPERUSER_PASSWORD', 'MIGRATION_DATABASE_URL', 'POSTGRES_SUPERUSER'])(
    'refuses to start in production when %s is in its environment, without showing the value',
    (name) => {
      const message = failure(() =>
        loadConfig({ ...validEnv, NODE_ENV: 'production', [name]: FAKE_SECRET }),
      );
      expect(message).toContain(`${name}: must not be set for the API or the worker in production`);
      expect(message).not.toContain(FAKE_SECRET);
    },
  );

  it('allows them outside production (the db commands share the process environment in development)', () => {
    expect(() =>
      loadConfig({ ...validEnv, POSTGRES_SUPERUSER_PASSWORD: FAKE_SECRET }),
    ).not.toThrow();
  });

  it('ignores them when they are empty in production', () => {
    expect(() =>
      loadConfig({
        ...validEnv,
        NODE_ENV: 'production',
        IDEMPOTENCY_HMAC_KEY: HMAC_KEY,
        MIGRATION_DATABASE_URL: '',
      }),
    ).not.toThrow();
  });
});
