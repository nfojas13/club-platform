import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret } from '../../src/common/secret.js';
import { migrate } from '../../src/db/migrations/runner.js';
import { MigrationError } from '../../src/db/errors.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

let sandbox: Sandbox;
beforeAll(async () => {
  sandbox = await Sandbox.create();
});
afterAll(async () => {
  await sandbox.destroy();
});

async function failureOf(promise: Promise<unknown>): Promise<MigrationError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(MigrationError);
    return err as MigrationError;
  }
  throw new Error('expected the migration run to be refused');
}

const rows = (sql: string) =>
  sandbox.as(
    sandbox.migratorUrl(),
    async (c) => (await c.query(sql)).rows as Record<string, unknown>[],
  );

const FILES = {
  '0001_first.sql': 'CREATE TABLE t_first (id int PRIMARY KEY);',
  '0002_second.sql': 'CREATE TABLE t_second (id int PRIMARY KEY);\nINSERT INTO t_first VALUES (1);',
};

describe('migration runner (real PostgreSQL)', () => {
  it('applies the files once and in order, and records name and checksum', async () => {
    const dir = await sandbox.migrationsDir(FILES);
    const first = await sandbox.migrate(dir);
    expect(first.applied).toEqual(['0001_first.sql', '0002_second.sql']);

    const recorded = await rows(
      'SELECT version, name, checksum, applied_by FROM schema_migrations ORDER BY version',
    );
    expect(recorded.map((r) => [r.version, r.name])).toEqual([
      [1, 'first'],
      [2, 'second'],
    ]);
    expect(recorded[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(recorded[0]?.applied_by).toBe(sandbox.migratorRole);

    const second = await sandbox.migrate(dir);
    expect(second).toEqual({ applied: [], alreadyApplied: 2 });
    expect(await rows('SELECT count(*)::int AS n FROM t_first')).toEqual([{ n: 1 }]);
  });

  it('refuses an applied file that was edited, and applies nothing, not even new files', async () => {
    const dir = await sandbox.migrationsDir(FILES);
    await sandbox.writeFiles(dir, {
      '0001_first.sql': 'CREATE TABLE t_first (id int PRIMARY KEY, extra int);',
      '0003_third.sql': 'CREATE TABLE t_third (id int);',
    });
    const error = await failureOf(sandbox.migrate(dir));
    expect(error.code).toBe('checksum_mismatch');
    expect(error.message).toContain('0001_first.sql');
    expect(await rows(`SELECT to_regclass('t_third') AS t`)).toEqual([{ t: null }]);
  });

  it('refuses a file with CR line endings before it runs anything', async () => {
    const dir = await sandbox.migrationsDir({
      '0001_first.sql': `${FILES['0001_first.sql']}\nSELECT 1;`.replace(/\n/g, '\r\n'),
    });
    const error = await failureOf(sandbox.migrate(dir));
    expect(error.code).toBe('files_invalid');
    expect(error.message).toContain('carriage return');
  });

  it('refuses when the database is ahead of the files', async () => {
    const dir = await sandbox.migrationsDir({ '0001_first.sql': FILES['0001_first.sql'] });
    const error = await failureOf(sandbox.migrate(dir));
    expect(error.code).toBe('database_ahead');
    expect(error.message).toContain('2');
  });

  it('refuses a gap or a duplicate number before it touches the database', async () => {
    const other = await Sandbox.create();
    try {
      const gap = await other.migrationsDir({
        '0001_a.sql': 'SELECT 1;',
        '0003_c.sql': 'SELECT 1;',
      });
      expect((await failureOf(other.migrate(gap))).code).toBe('files_invalid');
      const dup = await other.migrationsDir({
        '0001_a.sql': 'SELECT 1;',
        '0001_b.sql': 'SELECT 1;',
      });
      expect((await failureOf(other.migrate(dup))).code).toBe('files_invalid');
      const table = await other.as(other.migratorUrl(), (c) =>
        rowsOf(c, `SELECT to_regclass('schema_migrations') AS t`),
      );
      expect(table).toEqual([{ t: null }]);
    } finally {
      await other.destroy();
    }
  });

  it('refuses an applied migrations table that was edited into a gap', async () => {
    const other = await Sandbox.create();
    try {
      const dir = await other.migrationsDir({
        '0001_a.sql': 'SELECT 1;',
        '0002_b.sql': 'SELECT 1;',
      });
      await other.migrate(dir);
      await other.as(other.migratorUrl(), (c) =>
        c.query('DELETE FROM schema_migrations WHERE version = 1'),
      );
      expect((await failureOf(other.migrate(dir))).code).toBe('state_invalid');
    } finally {
      await other.destroy();
    }
  });

  it('runs each file in its own transaction: a failure leaves nothing of that file', async () => {
    const other = await Sandbox.create();
    try {
      const dir = await other.migrationsDir({
        '0001_ok.sql': 'CREATE TABLE kept (id int);',
        '0002_bad.sql': 'CREATE TABLE half (id int);\nSELECT 1 / 0;',
      });
      const error = await failureOf(other.migrate(dir));
      expect(error.code).toBe('failed');
      expect(error.message).toContain('0002_bad.sql');
      expect(error.message).toContain('Nothing from it was applied');
      const state = await other.as(other.migratorUrl(), async (c) => ({
        kept: (await rowsOf(c, `SELECT to_regclass('kept') AS t`))[0],
        half: (await rowsOf(c, `SELECT to_regclass('half') AS t`))[0],
        versions: await rowsOf(c, 'SELECT version FROM schema_migrations'),
      }));
      expect(state.kept).toEqual({ t: 'kept' });
      expect(state.half).toEqual({ t: null });
      expect(state.versions).toEqual([{ version: 1 }]);
      // The file is fixed (it was never applied) and the next run goes on from number 2.
      await writeFile(path.join(dir, '0002_bad.sql'), 'CREATE TABLE half (id int);');
      await expect(other.migrate(dir)).resolves.toMatchObject({ applied: ['0002_bad.sql'] });
    } finally {
      await other.destroy();
    }
  });

  it('refuses a file that ends the transaction itself (the lint sees it)', async () => {
    const other = await Sandbox.create();
    try {
      const dir = await other.migrationsDir({ '0001_x.sql': 'CREATE TABLE x (id int);\nCOMMIT;' });
      const error = await failureOf(other.migrate(dir));
      expect(error.code).toBe('files_invalid');
      expect(error.message).toContain('COMMIT');
    } finally {
      await other.destroy();
    }
  });

  it('never applies a migration twice when several runners start together', async () => {
    const other = await Sandbox.create();
    try {
      const dir = await other.migrationsDir({
        '0001_log.sql': 'CREATE TABLE runs (n text PRIMARY KEY);',
        '0002_slow.sql': `SELECT pg_sleep(0.4);\nINSERT INTO runs VALUES ('slow');`,
        '0003_more.sql': `INSERT INTO runs VALUES ('more');`,
      });
      const results = await Promise.all(
        Array.from({ length: 6 }, () => other.migrate(dir, 20_000)),
      );
      const appliedTotal = results.flatMap((r) => r.applied);
      expect(appliedTotal.sort()).toEqual(['0001_log.sql', '0002_slow.sql', '0003_more.sql']);
      const state = await other.as(other.migratorUrl(), async (c) => ({
        runs: (await c.query('SELECT n FROM runs ORDER BY n')).rows,
        migrations: (await c.query('SELECT count(*)::int AS n FROM schema_migrations')).rows,
      }));
      expect(state.runs).toEqual([{ n: 'more' }, { n: 'slow' }]);
      expect(state.migrations).toEqual([{ n: 3 }]);
    } finally {
      await other.destroy();
    }
  });

  it('gives up with a clear error when another run holds the table lock too long', async () => {
    const other = await Sandbox.create();
    try {
      const dir = await other.migrationsDir({ '0001_a.sql': 'SELECT 1;' });
      await other.migrate(dir);
      const dir2 = await other.migrationsDir({
        '0001_a.sql': 'SELECT 1;',
        '0002_b.sql': 'SELECT 1;',
      });
      const holder = await other.connect(other.migratorUrl());
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE');
      try {
        const error = await failureOf(other.migrate(dir2, 300));
        expect(error.code).toBe('lock_timeout');
      } finally {
        await holder.end();
      }
      await expect(other.migrate(dir2)).resolves.toMatchObject({ applied: ['0002_b.sql'] });
    } finally {
      await other.destroy();
    }
  });

  it('cannot be blocked by the application role: not with the old advisory lock, not with the table', async () => {
    const other = await Sandbox.create();
    try {
      const dir = await other.migrationsDir({ '0001_a.sql': 'CREATE TABLE a (id int);' });
      await other.migrate(dir);
      const dir2 = await other.migrationsDir({
        '0001_a.sql': 'CREATE TABLE a (id int);',
        '0002_b.sql': 'CREATE TABLE b (id int);',
      });
      const app = await other.connect(other.appUrl());
      try {
        await app.query('SELECT pg_advisory_lock(7201001), pg_advisory_lock(7201002)');
        await app.query('BEGIN');
        await app.query('SELECT * FROM schema_migrations');
        expect(
          await sqlStateOfFailure(
            app.query('LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE'),
          ),
        ).toBe('42501');
        await app.query('ROLLBACK');
        await app.query('BEGIN');
        await app.query('SELECT * FROM schema_migrations');
        const started = Date.now();
        await expect(other.migrate(dir2, 2000)).resolves.toMatchObject({ applied: ['0002_b.sql'] });
        expect(Date.now() - started).toBeLessThan(5000);
        await app.query('ROLLBACK');
      } finally {
        await app.end();
      }
    } finally {
      await other.destroy();
    }
  });

  it('times a statement out when a table it needs is locked, tries again, then gives up with nothing applied', async () => {
    const other = await Sandbox.create();
    try {
      const dir = await other.migrationsDir({ '0001_t.sql': 'CREATE TABLE t (id int);' });
      await other.migrate(dir);
      const dir2 = await other.migrationsDir({
        '0001_t.sql': 'CREATE TABLE t (id int);',
        '0002_alter.sql': 'ALTER TABLE t ADD COLUMN extra int;',
      });
      const holder = await other.connect(other.migratorUrl());
      await holder.query('BEGIN');
      await holder.query('SELECT * FROM t'); // an open reader blocks ALTER TABLE
      const started = Date.now();
      try {
        const error = await failureOf(
          migrate({
            url: new Secret(other.migratorUrl()),
            dir: dir2,
            appRole: other.appRole,
            statementLockTimeoutMs: 300,
          }),
        );
        expect(error.code).toBe('lock_timeout');
        expect(error.message).toContain('Nothing from it was applied');
      } finally {
        await holder.end();
      }
      // Three tries of 0.3 s plus pauses: well under the 10 s that would mean an unbounded wait.
      expect(Date.now() - started).toBeLessThan(10_000);
      const columns = await other.as(other.migratorUrl(), (c) =>
        rowsOf(c, "SELECT column_name FROM information_schema.columns WHERE table_name = 't'"),
      );
      expect(columns).toEqual([{ column_name: 'id' }]);
      await expect(other.migrate(dir2)).resolves.toMatchObject({ applied: ['0002_alter.sql'] });
    } finally {
      await other.destroy();
    }
  });

  it.each([
    ['BEGIN;'],
    ['COMMIT;'],
    ['END;'],
    ['ROLLBACK;'],
    ['SAVEPOINT s;'],
    ["PREPARE TRANSACTION 'x';"],
    ['CREATE INDEX CONCURRENTLY i ON x (id);'],
    ['SET search_path = evil;'],
    ['SET ROLE postgres;'],
    ['SET SESSION AUTHORIZATION postgres;'],
    ['RESET ALL;'],
    ['DISCARD ALL;'],
    ["SELECT set_config('search_path', 'evil', false);"],
  ])('refuses %s before anything runs: no object, no history row', async (bad) => {
    const other = await Sandbox.create();
    try {
      const dir = await other.migrationsDir({
        '0001_good.sql': 'CREATE TABLE good (id int);',
        '0002_bad.sql': `CREATE TABLE x (id int);\n${bad}\nCREATE TABLE y (id int);`,
      });
      const error = await failureOf(other.migrate(dir));
      expect(error.code).toBe('files_invalid');
      expect(error.message).toContain('Nothing was applied');
      const state = await other.as(other.migratorUrl(), (c) =>
        rowsOf(
          c,
          "SELECT to_regclass('x') AS x, to_regclass('good') AS good, to_regclass('schema_migrations') AS history",
        ),
      );
      expect(state).toEqual([{ x: null, good: null, history: null }]);
    } finally {
      await other.destroy();
    }
  });

  it("refuses name'\\'; COMMIT (a word ending in e is not an escape-string prefix): nothing is applied", async () => {
    const other = await Sandbox.create();
    try {
      const dir = await other.migrationsDir({
        '0001_leak.sql': "CREATE TABLE leak(i int); SELECT name'\\'; COMMIT; SELECT '';",
      });
      const error = await failureOf(other.migrate(dir));
      expect(error.code).toBe('files_invalid');
      expect(error.message).toContain('COMMIT');
      const state = await other.as(other.migratorUrl(), (c) =>
        rowsOf(
          c,
          "SELECT to_regclass('leak') AS leak, to_regclass('schema_migrations') AS history",
        ),
      );
      expect(state).toEqual([{ leak: null, history: null }]);
    } finally {
      await other.destroy();
    }
  });

  it('puts session settings back between files, even ones the lint cannot see', async () => {
    const other = await Sandbox.create();
    try {
      const dir = await other.migrationsDir({
        '0001_sneaky.sql': `DO $$ BEGIN
  EXECUTE 'SE' || 'T search_path = evil';
  EXECUTE 'SE' || 'T lock_timeout = 0';
END $$;`,
        '0002_look.sql': `CREATE TABLE seen AS SELECT current_setting('search_path') AS sp, current_setting('lock_timeout') AS lt, current_user::text AS who;`,
      });
      await other.migrate(dir);
      const seen = await other.as(other.migratorUrl(), (c) => rowsOf(c, 'SELECT * FROM seen'));
      expect(seen).toEqual([{ sp: '"$user", public', lt: '5s', who: other.migratorRole }]);
    } finally {
      await other.destroy();
    }
  });

  it('refuses a migration role that has gained CREATEROLE', async () => {
    const other = await Sandbox.create();
    try {
      const admin = await other.superClient();
      await admin.query(`ALTER ROLE ${other.migratorRole} CREATEROLE`);
      await admin.end();
      const dir = await other.migrationsDir({ '0001_a.sql': 'SELECT 1;' });
      expect((await failureOf(other.migrate(dir))).code).toBe('role_unsafe');
    } finally {
      await other.destroy();
    }
  });

  it('refuses to run as a superuser', async () => {
    const dir = await sandbox.migrationsDir({ '0001_first.sql': FILES['0001_first.sql'] });
    const error = await failureOf(
      migrate({ url: new Secret(sandbox.superUrl()), dir, appRole: sandbox.appRole }),
    );
    expect(error.code).toBe('role_unsafe');
  });

  it('lets the app role read the migration records and nothing more', async () => {
    const read = await sandbox.as(sandbox.appUrl(), (c) =>
      rowsOf(c, 'SELECT count(*)::int AS n FROM schema_migrations'),
    );
    expect(read).toEqual([{ n: 2 }]);
    for (const statement of [
      `INSERT INTO schema_migrations (version, name, checksum) VALUES (99, 'x', '${'a'.repeat(64)}')`,
      `UPDATE schema_migrations SET checksum = '${'b'.repeat(64)}'`,
      'DELETE FROM schema_migrations',
      'TRUNCATE schema_migrations',
    ]) {
      const state = await sandbox.as(sandbox.appUrl(), (c) =>
        sqlStateOfFailure(c.query(statement)),
      );
      expect(state, statement).toBe('42501');
    }
  });
});
