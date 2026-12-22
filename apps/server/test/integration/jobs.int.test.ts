import { sql } from 'drizzle-orm';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/common/config/config.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { Database, queryableOf } from '../../src/db/database.js';
import { loadMigrationFiles } from '../../src/db/migrations/files.js';
import { assertReadyForService } from '../../src/db/startup-check.js';
import { JobQueue } from '../../src/db/jobs/index.js';
import { captureLogger, validEnv } from '../helpers.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

/**
 * P1-13, durable jobs: pg-boss runs as the application role, which has no DDL right and owns
 * nothing. Its schema comes from migration 0007; jobs are added in the transaction of the change.
 */

let sandbox: Sandbox;
const opened: { db: Database; jobs: JobQueue }[] = [];

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
});
afterEach(async () => {
  for (const { db, jobs } of opened.splice(0)) {
    await jobs.stop(5000);
    await db.close();
  }
});
afterAll(async () => {
  await sandbox.destroy();
});

function open(url = sandbox.appUrl()) {
  const { logger, capture } = captureLogger();
  const db = Database.fromConfig(loadConfig({ ...validEnv, DATABASE_URL: url }), logger);
  const jobs = new JobQueue(db, logger);
  opened.push({ db, jobs });
  return { db, jobs, capture };
}

const count = async (db: Database, queue: string, state?: string) =>
  Number(
    (
      (
        await queryableOf(db).query(
          'SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1 AND ($2::text IS NULL OR state::text = $2)',
          [queue, state ?? null],
        )
      ).rows[0] as { n: number }
    ).n,
  );

async function waitFor(check: () => Promise<boolean>, what: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('pg-boss schema and rights (migration 0007)', () => {
  it('installs schema version 49, owned by the migration role', async () => {
    const rows = await sandbox.as(sandbox.superUrl(), (c) =>
      rowsOf(
        c,
        `SELECT (SELECT version FROM pgboss.version) AS version,
                (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'pgboss') AS owner,
                (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'pgboss' AND c.relowner <> (SELECT nspowner FROM pg_namespace WHERE nspname = 'pgboss')) AS other_owners`,
      ),
    );
    expect(rows[0]).toEqual({ version: 49, owner: sandbox.migratorRole, other_owners: 0 });
  });

  it('keeps the start-up check satisfied: the application role owns nothing and cannot create', async () => {
    const { db } = open();
    const files = await loadMigrationFiles(defaultMigrationsDir());
    await expect(assertReadyForService(queryableOf(db), files)).resolves.toBeUndefined();
  });

  it.each([
    ['create a table', 'CREATE TABLE pgboss.extra (id int)'],
    [
      'create a partitioned queue',
      `SELECT pgboss.create_queue('partitioned', '{"policy":"standard","partition":"true"}')`,
    ],
    ['delete a queue', `SELECT pgboss.delete_queue('nothing')`],
    ['call a DDL helper', `SELECT pgboss.job_table_run('SELECT 1', 'job_common')`],
    [
      'write to the async migration table',
      `INSERT INTO pgboss.bam (name, version, table_name, command) VALUES ('x', 1, 'job_common', 'DROP TABLE x')`,
    ],
    ['truncate the job table', 'TRUNCATE pgboss.job'],
    ['create an index', 'CREATE INDEX x ON pgboss.job (name)'],
    [
      'create a function in the schema',
      'CREATE FUNCTION pgboss.f() RETURNS int LANGUAGE sql AS $$SELECT 1$$',
    ],
  ])('refuses the application role to %s', async (what, statement) => {
    const state = await sandbox.as(sandbox.appUrl(), (c) => sqlStateOfFailure(c.query(statement)));
    // The CHECK on pgboss.queue (H1) refuses the partitioned queue before any right is looked at.
    expect(state).toBe(what === 'create a partitioned queue' ? '23514' : '42501');
  });

  it('lets the application role do the data work pg-boss needs', async () => {
    const state = await sandbox.as(sandbox.appUrl(), (c) =>
      sqlStateOfFailure(
        c.query(
          `SELECT pgboss.create_queue('plain_queue', '{"policy":"standard"}'::jsonb), pgboss.job_now()`,
        ),
      ),
    );
    expect(state).toBeUndefined();
    const app = await sandbox.as(sandbox.appUrl(), (c) =>
      rowsOf(
        c,
        `SELECT has_schema_privilege('pgboss', 'CREATE') AS c, has_schema_privilege('pgboss', 'USAGE') AS u`,
      ),
    );
    expect(app[0]).toEqual({ c: false, u: true });
  });
});

describe('pgboss.queue cannot name another table (H1)', () => {
  const insertQueue = (name: string, partition: boolean, table: string) =>
    `INSERT INTO pgboss.queue (name, policy, retry_limit, retry_delay, retry_backoff, expire_seconds,
       retention_seconds, deletion_seconds, partition, table_name)
     VALUES ('${name}', 'standard', 1, 1, false, 60, 60, 60, ${partition}, '${table}')`;

  it.each([
    ['partition = true', true, 'job_common'],
    ['another table name', false, "x''; DROP SCHEMA pgboss CASCADE; --"],
    ['another plain table name', false, 'job'],
  ])('refuses an insert by the application role with %s', async (_what, partition, table) => {
    const state = await sandbox.as(sandbox.appUrl(), (c) =>
      sqlStateOfFailure(
        c.query(insertQueue(`q_${Math.random().toString(36).slice(2, 8)}`, partition, table)),
      ),
    );
    expect(['23514', '42501']).toContain(state);
  });

  it('refuses an update of name, partition or table_name by the application role, and allows the rest', async () => {
    await sandbox.as(sandbox.appUrl(), (c) =>
      c.query(`SELECT pgboss.create_queue('h1_queue', '{"policy":"standard"}'::jsonb)`),
    );
    for (const set of [`table_name = 'job'`, 'partition = true', `name = 'h1_other'`]) {
      const state = await sandbox.as(sandbox.appUrl(), (c) =>
        sqlStateOfFailure(c.query(`UPDATE pgboss.queue SET ${set} WHERE name = 'h1_queue'`)),
      );
      expect(state, set).toBe('42501');
    }
    const ok = await sandbox.as(sandbox.appUrl(), (c) =>
      sqlStateOfFailure(c.query(`UPDATE pgboss.queue SET retry_limit = 3 WHERE name = 'h1_queue'`)),
    );
    expect(ok).toBeUndefined();
  });

  it('refuses the same writes even if the application role were given the rights (the CHECK)', async () => {
    const state = await sandbox.as(sandbox.superUrl(), (c) =>
      sqlStateOfFailure(c.query(insertQueue('h1_super', false, 'other_table'))),
    );
    expect(state).toBe('23514');
  });

  it('does not let the application role change the schema version, only the upkeep timestamps', async () => {
    const bad = await sandbox.as(sandbox.appUrl(), (c) =>
      sqlStateOfFailure(c.query(`UPDATE pgboss.version SET version = 1`)),
    );
    expect(bad).toBe('42501');
    const ok = await sandbox.as(sandbox.appUrl(), (c) =>
      sqlStateOfFailure(c.query(`UPDATE pgboss.version SET cron_on = now() WHERE false`)),
    );
    expect(ok).toBeUndefined();
  });

  it('runs nothing from the queue table when the migration role calls job_table_run', async () => {
    // Even a row that got in by other means cannot get here: the CHECK refuses it. What the helper
    // runs is the command it is given, against job_common, and nothing that was stored in a queue row.
    await sandbox.as(sandbox.appUrl(), (c) =>
      c.query(`SELECT pgboss.create_queue('h1_helper', '{"policy":"standard"}'::jsonb)`),
    );
    const rows = await sandbox.as(sandbox.migratorUrl(), async (c) => {
      await c.query(`SELECT pgboss.job_table_run('SELECT 1', 'job_common')`);
      return rowsOf(c, `SELECT DISTINCT table_name, partition FROM pgboss.queue`);
    });
    expect(rows).toEqual([{ table_name: 'job_common', partition: false }]);
  });
});

describe('start-up check beyond the public schema (M1)', () => {
  async function refused(change: string, undo: string) {
    await sandbox.as(sandbox.superUrl(), (c) => c.query(change));
    try {
      const { db } = open();
      const files = await loadMigrationFiles(defaultMigrationsDir());
      await expect(assertReadyForService(queryableOf(db), files)).rejects.toMatchObject({
        code: 'security_guards_unprotected',
      });
    } finally {
      await sandbox.as(sandbox.superUrl(), (c) => c.query(undo));
    }
  }
  const app = () => sandbox.appRole;

  it('refuses when the application role may create objects in pgboss', async () => {
    await refused(
      `GRANT CREATE ON SCHEMA pgboss TO "${app()}"`,
      `REVOKE CREATE ON SCHEMA pgboss FROM "${app()}"`,
    );
  });
  it('refuses when the application role may change pgboss.bam', async () => {
    await refused(
      `GRANT UPDATE ON pgboss.bam TO "${app()}"`,
      `REVOKE UPDATE ON pgboss.bam FROM "${app()}"`,
    );
  });
  it('refuses when the application role may update pgboss.queue.table_name', async () => {
    await refused(
      `GRANT UPDATE (table_name) ON pgboss.queue TO "${app()}"`,
      `REVOKE UPDATE (table_name) ON pgboss.queue FROM "${app()}"`,
    );
  });
  it('refuses when the application role may execute another pgboss function', async () => {
    await refused(
      `GRANT EXECUTE ON FUNCTION pgboss.job_table_run(text, text, text) TO "${app()}"`,
      `REVOKE EXECUTE ON FUNCTION pgboss.job_table_run(text, text, text) FROM "${app()}"`,
    );
  });
  it('refuses when the shared-table CHECK is gone', async () => {
    await refused(
      `ALTER TABLE pgboss.queue DROP CONSTRAINT queue_shared_table_check`,
      `ALTER TABLE pgboss.queue ADD CONSTRAINT queue_shared_table_check CHECK (partition = false AND table_name = 'job_common')`,
    );
  });
  it.each([
    ['outbox_events', 'UPDATE'],
    ['outbox_events', 'DELETE'],
    ['outbox_events', 'TRUNCATE'],
    ['outbox_events', 'TRIGGER'],
    ['outbox_events', 'REFERENCES'],
    ['outbox_deliveries', 'DELETE'],
    ['outbox_deliveries', 'TRUNCATE'],
    ['outbox_deliveries', 'TRIGGER'],
    ['pgboss.version', 'INSERT'],
    ['pgboss.version', 'DELETE'],
    ['pgboss.queue', 'TRIGGER'],
    ['pgboss.queue', 'TRUNCATE'],
  ])(
    'refuses when the application role holds %s on %s (the grant boundary)',
    async (table, right) => {
      await refused(
        `GRANT ${right} ON ${table} TO "${app()}"`,
        `REVOKE ${right} ON ${table} FROM "${app()}"`,
      );
    },
  );
  it('refuses when a pgboss function the server runs was changed', async () => {
    await refused(
      `ALTER FUNCTION pgboss.job_now() SECURITY DEFINER`,
      `ALTER FUNCTION pgboss.job_now() SECURITY INVOKER`,
    );
  });
});

describe('role set-up and the pgboss schema', () => {
  it('makes the empty schema for the migration role, again without change, and refuses a schema of another role', async () => {
    const fresh = await Sandbox.create();
    try {
      const owner = (admin: Client) =>
        rowsOf(
          admin,
          "SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'pgboss'",
        );
      expect(await fresh.as(fresh.superUrl(), owner)).toEqual([{ owner: fresh.migratorRole }]);
      await fresh.bootstrap();
      expect(await fresh.as(fresh.superUrl(), owner)).toEqual([{ owner: fresh.migratorRole }]);
      await fresh.as(fresh.superUrl(), (c) =>
        c.query(`ALTER SCHEMA pgboss OWNER TO ${fresh.appRole}`),
      );
      await expect(fresh.bootstrap()).rejects.toThrow(/pgboss exists and belongs to another role/);
    } finally {
      await fresh.destroy();
    }
  });

  it('cannot be filled before the role set-up has made the schema', async () => {
    const bare = await Sandbox.create({ bootstrap: false });
    try {
      await bare.bootstrap();
      await bare.as(bare.superUrl(), (c) => c.query('DROP SCHEMA pgboss'));
      await expect(bare.migrate(defaultMigrationsDir())).rejects.toThrow(/pgboss/);
    } finally {
      await bare.destroy();
    }
  });
});

describe('JobQueue', () => {
  it('refuses to start when pg-boss is not installed', async () => {
    const bare = await Sandbox.create();
    try {
      const dir = await bare.migrationsDir({ '0001_a.sql': 'CREATE TABLE a (id int);' });
      await bare.migrate(dir);
      const { logger } = captureLogger();
      const db = Database.fromConfig(
        loadConfig({ ...validEnv, DATABASE_URL: bare.appUrl() }),
        logger,
      );
      try {
        await expect(new JobQueue(db, logger).start({ supervise: false })).rejects.toThrow(
          /pgboss|not installed/,
        );
      } finally {
        await db.close();
      }
    } finally {
      await bare.destroy();
    }
  });

  it('adds a job only when the transaction commits, and runs it', async () => {
    const { db, jobs } = open();
    await jobs.start({ supervise: true });
    await jobs.ensureQueue('p1_13_commit');
    await jobs.ensureQueue('p1_13_commit'); // again: no error
    const seen: Record<string, unknown>[] = [];
    await jobs.work(
      'p1_13_commit',
      (data) => {
        seen.push(data);
        return Promise.resolve();
      },
      { pollingIntervalSeconds: 0.5 },
    );

    // Rolled back: no job exists, and none runs.
    await expect(
      db.withTransaction({ isolation: 'read committed' }, async (tx) => {
        await jobs.enqueue(tx, 'p1_13_commit', { n: 'rolled-back' });
        // Not visible to other connections before the commit.
        expect(await count(db, 'p1_13_commit')).toBe(0);
        throw new Error('business failure');
      }),
    ).rejects.toThrow('business failure');
    expect(await count(db, 'p1_13_commit')).toBe(0);

    // Committed: it exists after the commit, together with the business row.
    await db.withTransaction({ isolation: 'read committed' }, async (tx) => {
      await tx.db.execute(sql`SELECT 1`);
      await jobs.enqueue(tx, 'p1_13_commit', { n: 'committed' });
      expect(await count(db, 'p1_13_commit')).toBe(0);
    });
    await waitFor(() => Promise.resolve(seen.length > 0), 'the job to run');
    expect(seen).toEqual([{ n: 'committed' }]);
    await waitFor(async () => (await count(db, 'p1_13_commit', 'completed')) === 1, 'completion');
  });

  it('does not add a job with the same singleton key twice while one waits', async () => {
    const { db, jobs } = open();
    await jobs.start({ supervise: false });
    await jobs.ensureQueue('p1_13_single', { policy: 'short' });
    const ids = await db.withTransaction({ isolation: 'read committed' }, async (tx) => [
      await jobs.enqueue(tx, 'p1_13_single', { a: 1 }, { singletonKey: 'k' }),
      await jobs.enqueue(tx, 'p1_13_single', { a: 2 }, { singletonKey: 'k' }),
    ]);
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[1]).toBeNull();
    expect(await count(db, 'p1_13_single')).toBe(1);
  });

  it('retries a failed job and then stops, with no DDL', async () => {
    const { db, jobs } = open();
    await jobs.start({ supervise: true });
    await jobs.ensureQueue('p1_13_retry', { retryLimit: 1, retryDelaySeconds: 1 });
    let runs = 0;
    await jobs.work(
      'p1_13_retry',
      () => {
        runs += 1;
        return Promise.reject(
          new Error('always fails password=hunter2 SELECT secret FROM operators'),
        );
      },
      { pollingIntervalSeconds: 0.5 },
    );
    await db.withTransaction({ isolation: 'read committed' }, (tx) =>
      jobs.enqueue(tx, 'p1_13_retry', { x: 1 }),
    );
    await waitFor(async () => (await count(db, 'p1_13_retry', 'failed')) === 1, 'the job to fail');
    expect(runs).toBe(2);
    // The stored error is the class name only: no message, no stack.
    const output = await queryableOf(db).query(
      "SELECT output::text AS output FROM pgboss.job WHERE name = 'p1_13_retry'",
    );
    const stored = (output.rows as { output: string }[]).map((r) => r.output).join(' ');
    expect(stored).not.toMatch(/hunter2|SELECT|operators|always fails/);
  });

  it('sets the retention of a queue itself, and lets a caller choose another', async () => {
    const { db, jobs } = open();
    await jobs.start({ supervise: false });
    await jobs.ensureQueue('p1_13_keep');
    await jobs.ensureQueue('p1_13_keep_short', { retentionSeconds: 3600, deleteAfterSeconds: 600 });
    const rows = (
      await queryableOf(db).query(
        "SELECT name, retention_seconds, deletion_seconds FROM pgboss.queue WHERE name LIKE 'p1_13_keep%' ORDER BY name",
      )
    ).rows;
    expect(rows).toEqual([
      { name: 'p1_13_keep', retention_seconds: 14 * 86_400, deletion_seconds: 7 * 86_400 },
      { name: 'p1_13_keep_short', retention_seconds: 3600, deletion_seconds: 600 },
    ]);
  });

  it('does its upkeep as the application role, without DDL and without errors', async () => {
    const { db, jobs, capture } = open();
    await jobs.start({ supervise: true });
    await jobs.ensureQueue('p1_13_upkeep', { expireInSeconds: 60 });
    await db.withTransaction({ isolation: 'read committed' }, (tx) =>
      jobs.enqueue(tx, 'p1_13_upkeep', { x: 1 }),
    );
    await jobs.maintain();
    const text = capture.text;
    expect(text).not.toMatch(/job queue error/);
    expect(await count(db, 'p1_13_upkeep', 'created')).toBe(1);
  });

  it('refuses a bad queue name and oversized data', async () => {
    const { db, jobs } = open();
    await jobs.start({ supervise: false });
    await expect(jobs.ensureQueue('Bad Name')).rejects.toThrow(RangeError);
    await db.withTransaction({ isolation: 'read committed' }, async (tx) => {
      await expect(jobs.enqueue(tx, 'x', { big: 'a'.repeat(70_000) })).rejects.toThrow(RangeError);
      // The same payload rules as an outbox event: no secret keys or values, no personal data.
      for (const data of [
        { pinCode: 1 },
        { list: [{ email: 'a@b.c' }] },
        { v: 'Bearer abc' },
        { n: 1.5 },
      ]) {
        await expect(jobs.enqueue(tx, 'x', data)).rejects.toThrow(RangeError);
      }
      for (const singletonKey of [
        'someone@example.com',
        'Bearer abc',
        'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1',
      ]) {
        await expect(jobs.enqueue(tx, 'x', { a: 1 }, { singletonKey })).rejects.toThrow(RangeError);
      }
    });
  });

  it('waits for a running job when it stops, and leaves the pool open', async () => {
    const { db, jobs } = open();
    await jobs.start({ supervise: false });
    await jobs.ensureQueue('p1_13_stop');
    let finished = false;
    let started = false;
    await jobs.work(
      'p1_13_stop',
      async () => {
        started = true;
        await new Promise((resolve) => setTimeout(resolve, 600));
        finished = true;
      },
      { pollingIntervalSeconds: 0.5 },
    );
    await db.withTransaction({ isolation: 'read committed' }, (tx) =>
      jobs.enqueue(tx, 'p1_13_stop', {}),
    );
    await waitFor(() => Promise.resolve(started), 'the job to start');
    await jobs.stop(10_000);
    expect(finished).toBe(true);
    expect(await db.ping()).toBe(true);
  });
});
