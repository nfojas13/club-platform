import { Client } from 'pg';
import { redactString } from '../../common/logging/redact.js';
import type { Secret } from '../../common/secret.js';
import { MIGRATIONS_TABLE } from '../constants.js';
import { UrlProblem, parsePostgresUrl, pgConnection } from '../../common/config/connection-url.js';
import { MigrationError } from '../errors.js';
import { formatSql, type Queryable } from '../sql-format.js';
import { loadMigrationFiles, type MigrationFile } from './files.js';
import { assessMigrations, type AppliedMigration, type MigrationProblem } from './plan.js';

export interface MigrateOptions {
  /** Connects as the migration role. */
  readonly url: Secret;
  readonly dir: string;
  /** Gets read access to the migrations table and nothing else on it. */
  readonly appRole?: string;
  /** Longest wait for another runner to finish (default 60 s). */
  readonly lockTimeoutMs?: number;
  /** Longest wait for a lock that a migration statement needs; the file is tried again (default 5 s). */
  readonly statementLockTimeoutMs?: number;
  readonly log?: (line: string) => void;
}

const LOCK_RETRIES = 3;
const RETRY_PAUSE_MS = 500;

export interface MigrateResult {
  /** File names applied by this run, in order. */
  readonly applied: readonly string[];
  /** Number of migrations that were already applied. */
  readonly alreadyApplied: number;
}

const CREATE_TABLE = `
CREATE TABLE IF NOT EXISTS public.${MIGRATIONS_TABLE} (
  version    integer     PRIMARY KEY CHECK (version > 0),
  name       text        NOT NULL,
  checksum   text        NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
  applied_at timestamptz NOT NULL DEFAULT now(),
  applied_by text        NOT NULL DEFAULT current_user
)`;

/** SQLSTATE of an error from pg, or undefined. */
export function sqlStateOf(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code: unknown = err.code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** The rows of the migrations table, or undefined when the table does not exist. */
export async function readAppliedMigrations(
  db: Queryable,
): Promise<AppliedMigration[] | undefined> {
  try {
    const { rows } = await db.query(
      `SELECT version, name, checksum FROM public.${MIGRATIONS_TABLE} ORDER BY version`,
    );
    return rows.map((row) => ({
      version: Number(row.version),
      name: String(row.name),
      checksum: String(row.checksum),
    }));
  } catch (err) {
    if (sqlStateOf(err) === '42P01') return undefined;
    throw err;
  }
}

/** The error to throw for the first problem found, with a message that says what to do. */
export function migrationProblemError(problem: MigrationProblem): MigrationError {
  switch (problem.kind) {
    case 'checksum_mismatch':
      return new MigrationError(
        'checksum_mismatch',
        `Migration '${problem.filename}' was changed after it was applied. Never edit an applied migration; add a new one.`,
      );
    case 'name_mismatch':
      return new MigrationError(
        'checksum_mismatch',
        `Migration '${problem.filename}' has a different name than the one that was applied under its number.`,
      );
    case 'database_ahead':
      return new MigrationError(
        'database_ahead',
        `The database has migrations that these files do not have (numbers ${problem.versions.join(', ')}). Use the newer version of the code.`,
      );
    case 'applied_not_contiguous':
      return new MigrationError(
        'state_invalid',
        'The migrations table does not list migrations 1, 2, 3 and so on without gaps. It must not be edited by hand.',
      );
  }
}

const idOf = (rows: unknown[]): unknown => (rows[0] as { id?: unknown } | undefined)?.id;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The runner lock could not be taken in time. Not retried: another run is busy. */
class RunnerBusy extends Error {}

export async function ensureTable(client: Pick<Client, 'query'>): Promise<void> {
  // Two runners creating the table at once can collide in the catalog; the loser tries again.
  // Which SQLSTATE it gets depends on where it lost: unique index, table or row type (42710).
  for (let attempt = 1; ; attempt++) {
    try {
      await client.query(CREATE_TABLE);
      return;
    } catch (err) {
      if (attempt >= 5 || !['23505', '42P07', '42710'].includes(sqlStateOf(err) ?? '')) throw err;
      await sleep(50 * attempt);
    }
  }
}

/**
 * The app role may read the migration records (the server checks them at start-up) and nothing
 * else: default privileges would give it INSERT. Done under the table lock, and only when the
 * rights are not already right, so that a running server's read is not held up.
 */
async function fixRights(client: Client, appRole: string | undefined): Promise<void> {
  await client.query(`REVOKE ALL ON public.${MIGRATIONS_TABLE} FROM PUBLIC`);
  if (appRole === undefined) return;
  const { rows } = await client.query(
    `SELECT has_table_privilege($1, 'public.${MIGRATIONS_TABLE}', 'SELECT')
            AND NOT (has_any_column_privilege($1, 'public.${MIGRATIONS_TABLE}', 'INSERT')
                  OR has_any_column_privilege($1, 'public.${MIGRATIONS_TABLE}', 'UPDATE')
                  OR has_any_column_privilege($1, 'public.${MIGRATIONS_TABLE}', 'REFERENCES')
                  OR has_table_privilege($1, 'public.${MIGRATIONS_TABLE}', 'DELETE')
                  OR has_table_privilege($1, 'public.${MIGRATIONS_TABLE}', 'TRUNCATE')
                  OR has_table_privilege($1, 'public.${MIGRATIONS_TABLE}', 'TRIGGER')) AS ok`,
    [appRole],
  );
  if ((rows[0] as { ok?: unknown } | undefined)?.ok === true) return;
  await client.query(
    await formatSql(client, `REVOKE ALL ON public.${MIGRATIONS_TABLE} FROM %I`, appRole),
  );
  await client.query(
    await formatSql(client, `GRANT SELECT ON public.${MIGRATIONS_TABLE} TO %I`, appRole),
  );
}

function failed(file: MigrationFile, err: unknown): MigrationError {
  const state = sqlStateOf(err);
  const detail = err instanceof Error ? redactString(err.message) : 'unknown error';
  return new MigrationError(
    'failed',
    `Migration '${file.filename}' failed${state === undefined ? '' : ` (SQLSTATE ${state})`}: ${detail}. Nothing from it was applied.`,
  );
}

interface Step {
  readonly applied?: MigrationFile;
  /** Rows that were in the table before this step. */
  readonly rows: number;
}

/**
 * One transaction: take the table lock (this is what makes runners wait for each other: the app
 * role cannot take it, and no one can guess it as they can an advisory lock), read what is applied,
 * and run the next pending file together with its record.
 */
async function applyNext(
  client: Client,
  files: readonly MigrationFile[],
  waitMs: number,
  statementLockMs: number,
  appRole: string | undefined,
): Promise<Step> {
  await client.query('BEGIN');
  let file: MigrationFile | undefined;
  try {
    await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${waitMs}ms`]);
    try {
      await client.query(`LOCK TABLE public.${MIGRATIONS_TABLE} IN SHARE ROW EXCLUSIVE MODE`);
    } catch (err) {
      if (sqlStateOf(err) === '55P03') throw new RunnerBusy();
      throw err;
    }
    // The statements of a migration must not wait long for a lock held by a busy server.
    await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${statementLockMs}ms`]);
    await fixRights(client, appRole);
    const applied = (await readAppliedMigrations(client)) ?? [];
    const { problems, pending } = assessMigrations(files, applied);
    const [first] = problems;
    if (first !== undefined) throw migrationProblemError(first);
    file = pending[0];
    if (file === undefined) {
      await client.query('COMMIT');
      return { rows: applied.length };
    }
    // A migration cannot name the application role (it differs per environment), so the runner
    // hands it over as a setting that lasts for this transaction only. The helper functions of
    // migration 0002 read it (`club_app_privileges`).
    if (appRole !== undefined) {
      await client.query(`SELECT set_config('club.app_role', $1, true)`, [appRole]);
    }
    const before = await client.query('SELECT txid_current()::text AS id');
    // No parameters: PostgreSQL then accepts several statements in one string.
    await client.query(file.sql);
    const after = await client.query('SELECT txid_current()::text AS id');
    if (idOf(before.rows) !== idOf(after.rows)) {
      // Lint should have refused this already. If the file still managed to end our transaction,
      // part of it may have been committed, so say so.
      throw new MigrationError(
        'failed',
        `Migration '${file.filename}' ended the transaction itself, so part of it may have been applied. Check the database by hand.`,
      );
    }
    await client.query(
      `INSERT INTO public.${MIGRATIONS_TABLE} (version, name, checksum) VALUES ($1, $2, $3)`,
      [file.version, file.name, file.checksum],
    );
    await client.query('COMMIT');
    return { applied: file, rows: applied.length };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (err instanceof MigrationError || err instanceof RunnerBusy) throw err;
    if (file === undefined) throw err;
    if (sqlStateOf(err) === '55P03') throw err; // the caller may try again
    throw failed(file, err);
  }
}

/** The settings of the session that a migration could have changed are put back between files. */
async function resetSession(client: Client): Promise<void> {
  await client.query('DISCARD ALL');
}

/**
 * Applies the migrations that are not applied yet. Each file runs in its own transaction, together
 * with the record that it ran. Refuses (and changes nothing) when a file does not pass the lint,
 * an applied file was edited, the numbers have gaps or duplicates, or the database is ahead of the
 * files. Runners that start at the same time wait for each other on a lock of the migrations
 * table, so a migration never runs twice.
 */
export async function migrate(options: MigrateOptions): Promise<MigrateResult> {
  const log = options.log ?? (() => undefined);
  const files = await loadMigrationFiles(options.dir);
  let target;
  try {
    target = parsePostgresUrl(options.url);
  } catch (err) {
    if (err instanceof UrlProblem) {
      throw new MigrationError('failed', `The migration database URL ${err.message}`);
    }
    throw err;
  }
  const client = new Client({
    application_name: 'club-migrate',
    ...pgConnection(target),
    statement_timeout: 600_000,
    idle_in_transaction_session_timeout: 60_000,
  });
  try {
    await client.connect();
    const role = await client.query(
      `SELECT rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls AS powerful
       FROM pg_roles WHERE rolname = current_user`,
    );
    if ((role.rows[0] as { powerful?: unknown } | undefined)?.powerful !== false) {
      throw new MigrationError(
        'role_unsafe',
        'Migrations must run as the migration role: not a superuser and without CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS. Check MIGRATION_DATABASE_URL.',
      );
    }
    await ensureTable(client);
    const done: string[] = [];
    let alreadyApplied: number | undefined;
    for (;;) {
      let step: Step | undefined;
      for (let attempt = 1; step === undefined; attempt++) {
        try {
          step = await applyNext(
            client,
            files,
            options.lockTimeoutMs ?? 60_000,
            options.statementLockTimeoutMs ?? 5000,
            options.appRole,
          );
        } catch (err) {
          if (sqlStateOf(err) !== '55P03' || attempt >= LOCK_RETRIES) {
            if (sqlStateOf(err) === '55P03') {
              throw new MigrationError(
                'lock_timeout',
                'A migration waited too long for a lock held by another session. Nothing from it was applied.',
              );
            }
            throw err;
          }
          await sleep(RETRY_PAUSE_MS);
        }
      }
      alreadyApplied ??= step.rows;
      if (step.applied === undefined) break;
      log(`applied ${step.applied.filename}`);
      done.push(step.applied.filename);
      await resetSession(client);
    }
    return { applied: done, alreadyApplied };
  } catch (err) {
    if (err instanceof RunnerBusy) {
      throw new MigrationError(
        'lock_timeout',
        'Another migration run holds the lock. Try again when it has finished.',
      );
    }
    if (err instanceof MigrationError) throw err;
    const state = sqlStateOf(err);
    throw new MigrationError(
      'failed',
      `Migration run failed${state === undefined ? '' : ` (SQLSTATE ${state})`}: ${err instanceof Error ? redactString(err.message) : 'unknown error'}`,
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}
