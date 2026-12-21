import { z } from 'zod';
import {
  ConfigError,
  connectionUrl,
  integer,
  optional,
  parseEnv,
  required,
} from '../common/config/config.js';
import { Secret } from '../common/secret.js';
import { IDENTIFIER, checkUrl, type PostgresTarget } from '../common/config/connection-url.js';

const POSTGRES = ['postgres:', 'postgresql:'] as const;
const POSTGRES_MESSAGE = 'must be a postgres:// or postgresql:// URL';

/** Passwords: letters and digits only, 32 or more. `.env.example` shows how to make them. */
export const PASSWORD_RULE = /^[A-Za-z0-9]{32,}$/;

const migrationSchema = z.object({
  NODE_ENV: optional(z.enum(['development', 'test', 'production']), 'development'),
  DATABASE_URL: required(connectionUrl(POSTGRES, POSTGRES_MESSAGE)),
  MIGRATION_DATABASE_URL: required(connectionUrl(POSTGRES, POSTGRES_MESSAGE)),
  MIGRATION_LOCK_WAIT_MS: optional(
    integer(1000, 600_000, 'must be a whole number from 1000 to 600000'),
    '60000',
  ),
});

export interface MigrationConfig {
  /** Connects as the migration role. Never given to the API or the worker. */
  readonly migrationUrl: Secret;
  /** The application role: the migration runner grants it read access to its own records. */
  readonly appRole: string;
  /** Longest wait for the migration lock, and for any lock a migration needs. */
  readonly lockTimeoutMs: number;
}

/** Roles are named by the user part of the two URLs, and the names must be plain identifiers. */
function roleName(variable: string, target: PostgresTarget, problems: string[]): void {
  if (target.user.startsWith('pg_')) {
    problems.push(`${variable}: the user name must not start with pg_`);
  }
  if (!IDENTIFIER.test(target.user)) {
    problems.push(
      `${variable}: the user name must be lower case letters, digits and underscores, starting with a letter or underscore`,
    );
  }
}

export function loadMigrationConfig(
  env: Readonly<Record<string, string | undefined>>,
): MigrationConfig {
  const v = parseEnv(migrationSchema, env);
  const production = v.NODE_ENV === 'production';
  const problems: string[] = [];
  const app = checkUrl('DATABASE_URL', v.DATABASE_URL, production);
  const migrator = checkUrl('MIGRATION_DATABASE_URL', v.MIGRATION_DATABASE_URL, production);
  problems.push(...app.problems, ...migrator.problems);
  if (app.target && migrator.target) {
    roleName('DATABASE_URL', app.target, problems);
    roleName('MIGRATION_DATABASE_URL', migrator.target, problems);
    if (app.target.user === migrator.target.user) {
      problems.push('MIGRATION_DATABASE_URL: must use a different database user than DATABASE_URL');
    }
  }
  if (problems.length > 0 || !app.target) throw new ConfigError(problems);
  return {
    migrationUrl: v.MIGRATION_DATABASE_URL,
    appRole: app.target.user,
    lockTimeoutMs: v.MIGRATION_LOCK_WAIT_MS,
  };
}

const bootstrapSchema = z.object({
  DATABASE_URL: required(connectionUrl(POSTGRES, POSTGRES_MESSAGE)),
  MIGRATION_DATABASE_URL: required(connectionUrl(POSTGRES, POSTGRES_MESSAGE)),
  POSTGRES_SUPERUSER: optional(
    z.string().regex(IDENTIFIER, { error: 'must be a role name in lower case' }),
    'postgres',
  ),
  NODE_ENV: optional(z.enum(['development', 'test', 'production']), 'development'),
  POSTGRES_SUPERUSER_PASSWORD: required(
    z.string({ error: 'must be text' }).transform((value) => new Secret(value)),
  ),
});

export interface RoleSpec {
  readonly role: string;
  readonly password: Secret;
}

export interface BootstrapConfig {
  /** Connect with TLS and a checked certificate. */
  readonly verifyFull?: boolean;
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly superuser: string;
  readonly superuserPassword: Secret;
  readonly app: RoleSpec;
  readonly migrator: RoleSpec;
}

/**
 * Where the roles come from: the two URLs in the environment name them, give their passwords and
 * say which database they belong to. The superuser is used only by this command, and its password
 * is read from `POSTGRES_SUPERUSER_PASSWORD`, which the compose stack already uses.
 */
export function loadBootstrapConfig(
  env: Readonly<Record<string, string | undefined>>,
): BootstrapConfig {
  const v = parseEnv(bootstrapSchema, env);
  const production = v.NODE_ENV === 'production';
  const appUrl = checkUrl('DATABASE_URL', v.DATABASE_URL, production);
  const migratorUrl = checkUrl('MIGRATION_DATABASE_URL', v.MIGRATION_DATABASE_URL, production);
  const problems = [...appUrl.problems, ...migratorUrl.problems];
  const app = appUrl.target;
  const migrator = migratorUrl.target;
  if (!app || !migrator) throw new ConfigError(problems);
  roleName('DATABASE_URL', app, problems);
  roleName('MIGRATION_DATABASE_URL', migrator, problems);
  if (!IDENTIFIER.test(app.database)) {
    problems.push('DATABASE_URL: the database name must be lower case letters, digits and _');
  }
  if (app.user === migrator.user) {
    problems.push('MIGRATION_DATABASE_URL: must use a different database user than DATABASE_URL');
  }
  if (app.verifyFull !== migrator.verifyFull) {
    // The role set-up connects once, with the settings of both.
    problems.push('MIGRATION_DATABASE_URL: must use the same sslmode as DATABASE_URL');
  }
  if (
    app.host !== migrator.host ||
    app.port !== migrator.port ||
    app.database !== migrator.database
  ) {
    problems.push('MIGRATION_DATABASE_URL: must name the same server and database as DATABASE_URL');
  }
  const superuserPassword = v.POSTGRES_SUPERUSER_PASSWORD.reveal();
  const passwords = [
    ['DATABASE_URL', app.user, app.password],
    ['MIGRATION_DATABASE_URL', migrator.user, migrator.password],
    ['POSTGRES_SUPERUSER_PASSWORD', v.POSTGRES_SUPERUSER, superuserPassword],
  ] as const;
  for (const [variable, user, password] of passwords) {
    if (!PASSWORD_RULE.test(password) || /password/i.test(password) || password === user) {
      problems.push(
        `${variable}: the password must be 32 or more letters and digits, must not contain the word password and must not be the user name`,
      );
    }
  }
  if (app.user === v.POSTGRES_SUPERUSER || migrator.user === v.POSTGRES_SUPERUSER) {
    problems.push('DATABASE_URL and MIGRATION_DATABASE_URL: must not use the superuser');
  }
  if (new Set(passwords.map(([, , password]) => password)).size !== passwords.length) {
    problems.push('The three database passwords must all be different');
  }
  if (problems.length > 0) throw new ConfigError(problems);
  return {
    host: app.host,
    port: app.port,
    database: app.database,
    verifyFull: app.verifyFull,
    superuser: v.POSTGRES_SUPERUSER,
    superuserPassword: v.POSTGRES_SUPERUSER_PASSWORD,
    app: { role: app.user, password: new Secret(app.password) },
    migrator: { role: migrator.user, password: new Secret(migrator.password) },
  };
}
