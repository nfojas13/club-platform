import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getConstructionPlans } from 'pg-boss';
import { describe, expect, it } from 'vitest';
import { JOB_SCHEMA, defaultMigrationsDir } from '../constants.js';
import { lintMigration } from '../migrations/lint.js';

/**
 * Migration 0007 holds pg-boss's own construction plan. This keeps it equal to the installed package:
 * a version bump fails here until a new migration (from `getMigrationPlans`) is written.
 */

const MIGRATIONS = defaultMigrationsDir();
const read = (name: string) => readFile(path.join(MIGRATIONS, name), 'utf8');

/** What the migration runner supplies itself: the transaction, its time limits and the lock. */
const RUNNER_LINES = [
  /^\s*BEGIN;\s*$/,
  /^\s*COMMIT;\s*$/,
  /^\s*SET LOCAL lock_timeout\b.*;\s*$/,
  /^\s*SET LOCAL idle_in_transaction_session_timeout\b.*;\s*$/,
  /^\s*SELECT pg_advisory_xact_lock\(.*\);\s*$/,
];

function withoutRunnerLines(plan: string): string {
  return plan
    .split('\n')
    .filter((line) => !RUNNER_LINES.some((pattern) => pattern.test(line)))
    .join('\n')
    .trim();
}

describe('migration 0007 (pg-boss schema)', () => {
  it('is pg-boss 12.43.0 and the installed package makes the same plan', async () => {
    const sql = await read('0007_pgboss_schema.sql');
    const begin = '-- BEGIN pg-boss 12.43.0 construction plan\n';
    const end = '\n-- END pg-boss 12.43.0 construction plan';
    const body = sql.slice(sql.indexOf(begin) + begin.length, sql.indexOf(end));
    expect(
      body.trim(),
      'pg-boss changed: write a new migration from getMigrationPlans, and recheck pgboss.queue table_name before running job_table_run (see migration 0007)',
    ).toBe(withoutRunnerLines(getConstructionPlans('pgboss', { createSchema: false })));
  });

  it('uses the shared schema name (role set-up, job queue and migration agree)', async () => {
    const sql = await read('0007_pgboss_schema.sql');
    expect(sql).toContain(`SELECT '${JOB_SCHEMA}'::regnamespace;`);
    expect(sql).toContain(`club_app_schema_usage('${JOB_SCHEMA}'::regnamespace)`);
    expect(sql).toContain(`${JOB_SCHEMA}.queue`);
    // The plan names no other schema than the shared one.
    expect(getConstructionPlans(JOB_SCHEMA, { createSchema: false })).toContain(
      `${JOB_SCHEMA}.job`,
    );
  });

  it('pins pg-boss to the version the plan was taken from', async () => {
    const pkg = JSON.parse(
      await readFile(new URL('../../../package.json', import.meta.url), 'utf8'),
    ) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies['pg-boss']).toBe('12.43.0');
  });

  it.each([
    '0006_outbox_delivery_state.sql',
    '0007_pgboss_schema.sql',
    '0008_outbox_hardening.sql',
    '0009_outbox_retention.sql',
  ])('%s passes the migration lint', async (name) => {
    expect(lintMigration(await read(name))).toBeUndefined();
  });

  it('does not let the runner lines in: the runner supplies the transaction', async () => {
    const sql = await read('0007_pgboss_schema.sql');
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);\s*$/m);
    expect(sql).not.toMatch(/pg_advisory_xact_lock/);
  });
});
