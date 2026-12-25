import { EventEmitter } from 'node:events';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { runApi, runWorker, createApiApp, createInternalApp } from '../../src/bootstrap/run.js';
import type { ProcessLike } from '../../src/bootstrap/shutdown.js';
import { loadConfig } from '../../src/common/config/config.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { Database } from '../../src/db/database.js';
import { DatabaseModule } from '../../src/db/database.module.js';
import { DatabaseStartupError } from '../../src/db/errors.js';
import { HealthService } from '../../src/modules/health/index.js';
import { captureLogger, freePort, validEnv } from '../helpers.js';
import { Sandbox } from './sandbox.js';

class FakeProcess extends EventEmitter implements ProcessLike {
  readonly exits: number[] = [];
  private onExit: (() => void) | undefined;
  readonly exited = new Promise<void>((resolve) => (this.onExit = resolve));
  exit(code: number): void {
    this.exits.push(code);
    this.onExit?.();
  }
}

const sandboxes: Sandbox[] = [];
const apps: NestExpressApplication[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});
afterAll(async () => {
  await Promise.all(sandboxes.splice(0).map((s) => s.destroy()));
});

async function fresh(files?: Record<string, string>) {
  const sandbox = await Sandbox.create();
  sandboxes.push(sandbox);
  const dir = await sandbox.migrationsDir(
    files ?? { '0001_a.sql': 'CREATE TABLE a (id int);', '0002_b.sql': 'CREATE TABLE b (id int);' },
  );
  return { sandbox, dir };
}

function configFor(url: string) {
  return loadConfig({ ...validEnv, DATABASE_URL: url, LOG_LEVEL: 'debug' });
}

async function startOutcome(sandbox: Sandbox, dir: string, url = sandbox.appUrl()) {
  const { logger, capture } = captureLogger();
  try {
    const app = await createApiApp(configFor(url), logger, [
      DatabaseModule.register({ migrationsDir: dir }),
    ]);
    apps.push(app);
    return { app, logger, capture, code: undefined };
  } catch (err) {
    expect(err).toBeInstanceOf(DatabaseStartupError);
    return {
      app: undefined,
      logger,
      capture,
      code: (err as DatabaseStartupError).code,
      message: (err as Error).message,
    };
  }
}

describe('start-up check', () => {
  it('refuses to start when the migrations table is missing, and closes its connections', async () => {
    const { sandbox, dir } = await fresh();
    const outcome = await startOutcome(sandbox, dir);
    expect(outcome.code).toBe('migrations_table_missing');
    expect(await sandbox.connections(sandbox.appRole)).toBe(0);
  });

  it('refuses to start when a file is not applied yet', async () => {
    const { sandbox, dir } = await fresh();
    await sandbox.migrate(
      await sandbox.migrationsDir({ '0001_a.sql': 'CREATE TABLE a (id int);' }),
    );
    expect((await startOutcome(sandbox, dir)).code).toBe('migrations_unapplied');
  });

  it('refuses to start when an applied migration was edited', async () => {
    const { sandbox, dir } = await fresh();
    await sandbox.migrate(dir);
    await sandbox.writeFiles(dir, { '0001_a.sql': 'CREATE TABLE a (id int, edited int);' });
    const outcome = await startOutcome(sandbox, dir);
    expect(outcome.code).toBe('migrations_checksum_mismatch');
  });

  it('refuses to start when the database is ahead of the files', async () => {
    const { sandbox, dir } = await fresh();
    await sandbox.migrate(dir);
    const older = await sandbox.migrationsDir({ '0001_a.sql': 'CREATE TABLE a (id int);' });
    expect((await startOutcome(sandbox, older)).code).toBe('migrations_database_ahead');
  });

  it('refuses to start as the superuser or as the migration role', async () => {
    const { sandbox, dir } = await fresh();
    await sandbox.migrate(dir);
    expect((await startOutcome(sandbox, dir, sandbox.superUrl())).code).toBe('role_unsafe');
    expect((await startOutcome(sandbox, dir, sandbox.migratorUrl())).code).toBe('role_unsafe');
  });

  it('refuses to start when the database cannot be reached, showing nothing secret', async () => {
    const { sandbox, dir } = await fresh();
    const wrong = sandbox.appUrl('wrong-password-0000');
    const outcome = await startOutcome(sandbox, dir, wrong);
    expect(outcome.code).toBe('unreachable');
    expect(outcome.message).not.toContain('wrong-password');
    expect(outcome.capture.text).not.toContain('wrong-password');
    expect(outcome.capture.text).not.toContain(sandbox.appPassword);
  });

  it('starts when everything is in order, and readiness follows the database', async () => {
    const { sandbox, dir } = await fresh();
    await sandbox.migrate(dir);
    const { app, logger, capture } = await startOutcome(sandbox, dir);
    expect(app).toBeDefined();
    const internal = await createInternalApp(
      configFor(sandbox.appUrl()),
      logger,
      app!.get(HealthService),
    );
    apps.push(internal);
    const port = await freePort();
    await internal.listen(port, '127.0.0.1');
    const ready = () => fetch(`http://127.0.0.1:${port}/api/v1/health/ready`);
    expect((await ready()).status).toBe(200);

    // The database stops accepting connections: new ones are refused, open ones are cut.
    const admin = await sandbox.superClient('postgres');
    try {
      await admin.query(`ALTER ROLE ${sandbox.appRole} NOLOGIN`);
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1',
        [sandbox.appRole],
      );
      const down = await ready();
      expect(down.status).toBe(503);
      expect(await down.text()).toContain('database');
      await admin.query(`ALTER ROLE ${sandbox.appRole} LOGIN`);
      expect((await ready()).status).toBe(200);
    } finally {
      await admin.end();
    }
    expect(capture.text).not.toContain(sandbox.appPassword);

    await app!.close();
    await internal.close();
    apps.length = 0;
    expect(await sandbox.connections(sandbox.appRole)).toBe(0);
  });
});

describe('start-up check: rights beyond the application role', () => {
  // Each case changes something as the superuser, expects a refusal, undoes it, and expects a start.
  const cases: [string, string[], string[]][] = [
    ['a direct role membership', ['GRANT {mig} TO {app}'], ['REVOKE {mig} FROM {app}']],
    [
      'a membership through a chain of roles',
      [
        'CREATE ROLE {app}_r1',
        'CREATE ROLE {app}_r2',
        'GRANT {app}_r2 TO {app}_r1',
        'GRANT {app}_r1 TO {app}',
      ],
      ['DROP ROLE {app}_r1', 'DROP ROLE {app}_r2'],
    ],
    [
      'a built-in role',
      ['GRANT pg_read_all_data TO {app}'],
      ['REVOKE pg_read_all_data FROM {app}'],
    ],
    [
      'CREATE on the database',
      ['GRANT CREATE ON DATABASE {db} TO {app}'],
      ['REVOKE CREATE ON DATABASE {db} FROM {app}'],
    ],
    [
      'TEMPORARY on the database',
      ['GRANT TEMPORARY ON DATABASE {db} TO {app}'],
      ['REVOKE TEMPORARY ON DATABASE {db} FROM {app}'],
    ],
    [
      'CREATE on schema public',
      ['GRANT CREATE ON SCHEMA public TO {app}'],
      ['REVOKE CREATE ON SCHEMA public FROM {app}'],
    ],
    [
      'INSERT on the migrations table',
      ['GRANT INSERT ON schema_migrations TO {app}'],
      ['REVOKE INSERT ON schema_migrations FROM {app}'],
    ],
    [
      'UPDATE on one column of the migrations table',
      ['GRANT UPDATE (checksum) ON schema_migrations TO {app}'],
      ['REVOKE UPDATE (checksum) ON schema_migrations FROM {app}'],
    ],
    [
      'TRIGGER on the migrations table',
      ['GRANT TRIGGER ON schema_migrations TO {app}'],
      ['REVOKE TRIGGER ON schema_migrations FROM {app}'],
    ],
    [
      'REFERENCES on the migrations table',
      ['GRANT REFERENCES ON schema_migrations TO {app}'],
      ['REVOKE REFERENCES ON schema_migrations FROM {app}'],
    ],
    [
      'ownership of a function',
      [
        "CREATE FUNCTION public.owned() RETURNS int LANGUAGE sql AS 'SELECT 1'",
        'ALTER FUNCTION public.owned() OWNER TO {app}',
      ],
      ['DROP FUNCTION public.owned()'],
    ],
    [
      'ownership of a type',
      [
        "CREATE TYPE public.owned_type AS ENUM ('a')",
        'ALTER TYPE public.owned_type OWNER TO {app}',
      ],
      ['DROP TYPE public.owned_type'],
    ],
    ['ownership of a schema', ['CREATE SCHEMA other AUTHORIZATION {app}'], ['DROP SCHEMA other']],
    [
      'ownership of a table in another schema',
      [
        'CREATE SCHEMA other',
        'CREATE TABLE other.t (id int)',
        'ALTER TABLE other.t OWNER TO {app}',
      ],
      ['DROP SCHEMA other CASCADE'],
    ],
    ['CREATEDB', ['ALTER ROLE {app} CREATEDB'], ['ALTER ROLE {app} NOCREATEDB']],
    ['REPLICATION', ['ALTER ROLE {app} REPLICATION'], ['ALTER ROLE {app} NOREPLICATION']],
    ['BYPASSRLS', ['ALTER ROLE {app} BYPASSRLS'], ['ALTER ROLE {app} NOBYPASSRLS']],
  ];

  it.each(cases)(
    'refuses to start with %s, and starts again without it',
    async (_name, change, undo) => {
      const { sandbox, dir } = await fresh();
      await sandbox.migrate(dir);
      expect((await startOutcome(sandbox, dir)).code).toBeUndefined();
      await apps.pop()?.close();
      const fill = (sql: string) =>
        sql
          .replaceAll('{app}', sandbox.appRole)
          .replaceAll('{mig}', sandbox.migratorRole)
          .replaceAll('{db}', sandbox.database);
      const admin = await sandbox.superClient();
      try {
        for (const sql of change) await admin.query(fill(sql));
        const refused = await startOutcome(sandbox, dir);
        expect(refused.code).toBe('role_unsafe');
        expect(refused.message).not.toContain(sandbox.appRole);
        expect(await sandbox.connections(sandbox.appRole)).toBe(0);
        for (const sql of undo) await admin.query(fill(sql));
      } finally {
        await admin.end();
      }
      expect((await startOutcome(sandbox, dir)).code).toBeUndefined();
    },
  );

  it('refuses to start when the app role stored a setting for itself, and the role set-up clears it', async () => {
    const { sandbox, dir } = await fresh();
    await sandbox.migrate(dir);
    // What an injected application could do: change its own defaults for every later connection.
    await sandbox.as(sandbox.appUrl(), (c) =>
      c.query(`ALTER ROLE ${sandbox.appRole} SET statement_timeout = 0`),
    );
    const refused = await startOutcome(sandbox, dir);
    expect(refused.code).toBe('role_unsafe');
    await sandbox.bootstrap();
    expect((await startOutcome(sandbox, dir)).code).toBeUndefined();
  });

  it('runs with search_path=public whatever the role says', async () => {
    const { sandbox, dir } = await fresh();
    await sandbox.migrate(dir);
    const admin = await sandbox.superClient();
    await admin.query(`ALTER ROLE ${sandbox.appRole} SET search_path = pg_catalog`);
    await admin.end();
    const { logger } = captureLogger();
    const db = Database.fromConfig(
      loadConfig({ ...validEnv, DATABASE_URL: sandbox.appUrl() }),
      logger,
    );
    try {
      const shown = await db.withTransaction(
        { isolation: 'read committed' },
        async (tx) =>
          (await tx.db.execute(sql`SELECT current_setting('search_path') AS p`)).rows[0],
      );
      expect(shown).toEqual({ p: 'public' });
    } finally {
      await db.close();
    }
  });

  it('the role set-up removes a membership that someone added, and the server starts again', async () => {
    const { sandbox, dir } = await fresh();
    await sandbox.migrate(dir);
    const admin = await sandbox.superClient();
    try {
      await admin.query(`GRANT ${sandbox.migratorRole} TO ${sandbox.appRole}`);
    } finally {
      await admin.end();
    }
    expect((await startOutcome(sandbox, dir)).code).toBe('role_unsafe');
    await sandbox.bootstrap();
    expect((await startOutcome(sandbox, dir)).code).toBeUndefined();
  });

  it('runs with the configured time zone, statement timeout, lock timeout and idle transaction timeout', async () => {
    const { sandbox, dir } = await fresh();
    await sandbox.migrate(dir);
    const { logger } = captureLogger();
    const config = loadConfig({
      ...validEnv,
      DATABASE_URL: sandbox.appUrl(),
      DB_STATEMENT_TIMEOUT_MS: '12345',
      DB_LOCK_TIMEOUT_MS: '2345',
      DB_IDLE_IN_TX_TIMEOUT_MS: '34567',
    });
    const db = Database.fromConfig(config, logger);
    try {
      const shown = await db.withTransaction({ isolation: 'read committed' }, async (tx) => {
        const r = await tx.db.execute(
          sql`SELECT current_setting('TimeZone') AS zone, current_setting('statement_timeout') AS st,
                     current_setting('lock_timeout') AS lt, current_setting('idle_in_transaction_session_timeout') AS it`,
        );
        return r.rows[0];
      });
      expect(shown).toEqual({ zone: 'UTC', st: '12345ms', lt: '2345ms', it: '34567ms' });
    } finally {
      await db.close();
    }
  });
});

describe('API and worker processes', () => {
  async function deps(sandbox: Sandbox) {
    const proc = new FakeProcess();
    const stderr: string[] = [];
    const port = await freePort();
    const internalPort = await freePort();
    return {
      proc,
      stderr,
      internalPort,
      value: {
        env: {
          ...validEnv,
          DATABASE_URL: sandbox.appUrl(),
          API_PORT: String(port),
          INTERNAL_PORT: String(internalPort),
          LOG_LEVEL: 'silent',
          SHUTDOWN_GRACE_MS: '0',
        },
        proc,
        withDatabase: true,
        stderr: (text: string) => stderr.push(text),
      },
    };
  }

  it.each(['API', 'worker'] as const)(
    'the %s exits with code 1 and a fixed message when migrations are missing',
    async (kind) => {
      const sandbox = await Sandbox.create();
      sandboxes.push(sandbox);
      const { proc, stderr, value } = await deps(sandbox);
      const result = await (kind === 'API' ? runApi(value) : runWorker(value));
      expect(result).toBeUndefined();
      expect(proc.exits).toEqual([1]);
      const text = stderr.join('');
      expect(text).toContain('Database check failed (migrations_table_missing)');
      expect(text).not.toContain(sandbox.appPassword);
      expect(text).not.toContain('postgres://');
      expect(await sandbox.connections(sandbox.appRole)).toBe(0);
    },
  );

  it.each(['API', 'worker'] as const)(
    'the %s starts on a migrated database and closes the pool on SIGTERM',
    async (kind) => {
      const sandbox = await Sandbox.create();
      sandboxes.push(sandbox);
      await sandbox.migrate(defaultMigrationsDir());
      const { proc, internalPort, value } = await deps(sandbox);
      const running = await (kind === 'API' ? runApi(value) : runWorker(value));
      expect(running).toBeDefined();
      if (kind === 'API') {
        const response = await fetch(`http://127.0.0.1:${internalPort}/api/v1/health/ready`);
        expect(response.status).toBe(200);
      }
      expect(await sandbox.connections(sandbox.appRole)).toBeGreaterThan(0);
      proc.emit('SIGTERM');
      await proc.exited;
      expect(proc.exits).toEqual([0]);
      expect(await sandbox.connections(sandbox.appRole)).toBe(0);
    },
  );
});
