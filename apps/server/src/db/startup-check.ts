import { MIGRATIONS_TABLE } from './constants.js';
import { DatabaseStartupError } from './errors.js';
import {
  APPEND_ONLY_GUARD_FUNCTION,
  APPEND_ONLY_GUARD_SOURCE_SHA256,
  APPEND_ONLY_REGISTRY,
  OTHER_SCHEMA_EXECUTABLE,
  OUTBOX_FORBIDDEN_RIGHTS,
  OUTBOX_MIGRATION,
  PGBOSS_FORBIDDEN_RIGHTS,
  PGBOSS_FUNCTIONS,
  PGBOSS_LOCKED_COLUMNS,
  PGBOSS_MIGRATION,
  PGBOSS_QUEUE_CHECK_SHA256,
  PLACES_FORBIDDEN_RIGHTS,
  PLACES_MIGRATION,
  PLAY_FORBIDDEN_RIGHTS,
  PLAY_MIGRATION,
  SECURITY_DEFINER_ALLOWED,
  SECURITY_CHECKS,
  SECURITY_FUNCTIONS,
  SECURITY_MIGRATION,
  SECURITY_TRIGGERS,
  SESSION_FORBIDDEN_RIGHTS,
  SESSION_PURGE_MIGRATION,
} from './guards.js';
import type { MigrationFile } from './migrations/files.js';
import { assessMigrations } from './migrations/plan.js';
import { readAppliedMigrations, sqlStateOf } from './migrations/runner.js';
import type { Queryable } from './sql-format.js';

/**
 * What the role is and what it may do. "powerful" is any attribute that lets it go around the
 * table rights. A member of another role (directly or through a chain) may have that role's rights,
 * so membership alone is refused. Ownership is read from pg_shdepend, which lists every owned
 * object (tables, functions, types, schemas, sequences), not only tables in public.
 */
const ROLE_QUERY = `
SELECT r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls AS powerful,
       has_schema_privilege(r.oid, 'public', 'CREATE') AS can_create,
       has_database_privilege(r.oid, current_database(), 'CREATE')
         OR has_database_privilege(r.oid, current_database(), 'TEMPORARY') AS database_rights,
       EXISTS (SELECT 1 FROM pg_shdepend d
               WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = r.oid AND d.deptype = 'o'
                 AND d.dbid = (SELECT oid FROM pg_database WHERE datname = current_database())) AS owns_objects,
       EXISTS (SELECT 1 FROM pg_db_role_setting s WHERE s.setrole = r.oid) AS has_settings,
       EXISTS (SELECT 1 FROM pg_roles o WHERE o.oid <> r.oid AND pg_has_role(r.oid, o.oid, 'MEMBER')) AS has_memberships
FROM pg_roles r WHERE r.rolname = current_user`;

/** What the role may do with the migrations table: read it, and nothing else. */
const MIGRATIONS_QUERY = `
SELECT (SELECT bool_or(has_any_column_privilege(current_user, 'public.${MIGRATIONS_TABLE}', p))
        FROM unnest(ARRAY['INSERT','UPDATE','REFERENCES']) AS p)
       OR (SELECT bool_or(has_table_privilege(current_user, 'public.${MIGRATIONS_TABLE}', p))
           FROM unnest(ARRAY['DELETE','TRUNCATE','TRIGGER']) AS p) AS can_change,
       (SELECT c.relowner = r.oid FROM pg_class c, pg_roles r
        WHERE c.oid = 'public.${MIGRATIONS_TABLE}'::regclass AND r.rolname = current_user) AS owns_it`;

/**
 * For each registered [F] table, as the application role. tgtype bits: 1 row, 2 before, 8 delete,
 * 16 update, 32 truncate. A missing table is reported like a missing trigger.
 *  - rows_guarded, truncate_guarded: a trigger of the guard function for UPDATE/DELETE per row and for
 *    TRUNCATE per statement, both ENABLE ALWAYS (tgenabled 'A'), without a WHEN condition or column list.
 *  - trigger_count: the table has no other trigger (one could change or skip the guard's effect).
 *  - function_ok: the guard function is plpgsql, not SECURITY DEFINER, with search_path pg_catalog only,
 *    and its source text is the one of migration 0002 (compared by SHA-256, $2).
 *  - plain_table: an ordinary table (not a view, partitioned table or partition), with no rewrite rule
 *    (a rule could turn a DELETE into something else) and no inheritance parent or child.
 *  - can_change: this role holds UPDATE, DELETE, TRUNCATE, TRIGGER or REFERENCES.
 */
const APPEND_ONLY_QUERY = `
SELECT t.name AS table_name,
       coalesce((SELECT bool_or((g.tgtype & 27) = 27) FROM pg_trigger g
                 WHERE g.tgrelid = c.oid AND NOT g.tgisinternal AND g.tgenabled = 'A'
                   AND g.tgqual IS NULL AND g.tgattr::text = ''
                   AND g.tgfoid = to_regproc('${APPEND_ONLY_GUARD_FUNCTION}')), false) AS rows_guarded,
       coalesce((SELECT bool_or((g.tgtype & 35) = 34) FROM pg_trigger g
                 WHERE g.tgrelid = c.oid AND NOT g.tgisinternal AND g.tgenabled = 'A'
                   AND g.tgqual IS NULL AND g.tgattr::text = ''
                   AND g.tgfoid = to_regproc('${APPEND_ONLY_GUARD_FUNCTION}')), false) AS truncate_guarded,
       (SELECT count(*) FROM pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal) AS trigger_count,
       coalesce((SELECT NOT p.prosecdef AND l.lanname = 'plpgsql'
                        AND p.proconfig = ARRAY['search_path=pg_catalog']::text[]
                        AND encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') = $2
                 FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
                 WHERE p.oid = to_regproc('${APPEND_ONLY_GUARD_FUNCTION}')), false) AS function_ok,
       coalesce(c.relkind = 'r' AND NOT c.relispartition
                AND NOT EXISTS (SELECT 1 FROM pg_rewrite r WHERE r.ev_class = c.oid)
                AND NOT EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid), false) AS plain_table,
       c.oid IS NOT NULL AND (
         has_any_column_privilege(current_user, c.oid, 'UPDATE')
         OR has_any_column_privilege(current_user, c.oid, 'REFERENCES')
         OR has_table_privilege(current_user, c.oid, 'DELETE')
         OR has_table_privilege(current_user, c.oid, 'TRUNCATE')
         OR has_table_privilege(current_user, c.oid, 'TRIGGER')) AS can_change
FROM unnest($1::text[]) AS t(name)
LEFT JOIN pg_class c ON c.oid = to_regclass(format('public.%I', t.name))`;

/**
 * The security triggers, functions and CHECKs of migrations 0002-0005 (src/db/guards.ts). One row per
 * expected item with ok = true or false; items are strings joined with '|'.
 *  - trigger: table|name|function|fingerprint: exists, calls the function, ENABLE ALWAYS, and the
 *    fingerprint (tgtype, WHEN expression, UPDATE OF columns, arguments) is the recorded one.
 *  - function: name|sha256|definer|language|exec: source hash, SECURITY DEFINER or not, language,
 *    search_path exactly pg_catalog, and whether the application role (current_user) may execute it.
 *  - check: table|name|sha256: exists, validated, and the definition (without 'public.') has the hash.
 *  - definer: a SECURITY DEFINER function of any schema outside the system ones that is not in the
 *    allow-list ($4). Always a failing row.
 *  - execute: a function of the public schema that the application role (current_user) may execute
 *    although it is not one of the registered functions ($5; the registered ones are checked above).
 *    Always a failing row.
 * Not covered: the text of other CHECKs, columns, grants on tables, and what happens inside a DO block
 * run by the migration role (see ADR 0018, residual risks).
 */
const SECURITY_QUERY = `
SELECT 'trigger' AS kind, e.item,
       EXISTS (SELECT 1 FROM pg_trigger g
               WHERE g.tgrelid = to_regclass(format('public.%I', split_part(e.item, '|', 1)))
                 AND g.tgname = split_part(e.item, '|', 2) AND NOT g.tgisinternal AND g.tgenabled = 'A'
                 AND g.tgfoid = to_regproc(format('public.%I', split_part(e.item, '|', 3)))
                 AND encode(sha256(convert_to(concat_ws('|', g.tgtype::text,
                       coalesce(substring(pg_get_triggerdef(g.oid) from ' WHEN (.*) EXECUTE '), ''), g.tgattr::text,
                       encode(g.tgargs, 'hex')), 'UTF8')), 'hex') = split_part(e.item, '|', 4)) AS ok
FROM unnest($1::text[]) AS e(item)
UNION ALL
SELECT 'function', e.item,
       coalesce((SELECT p.prosecdef = (split_part(e.item, '|', 3) = 'definer')
                        AND l.lanname = split_part(e.item, '|', 4)
                        AND p.proconfig = ARRAY['search_path=pg_catalog']::text[]
                        AND encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') = split_part(e.item, '|', 2)
                        AND has_function_privilege(current_user, p.oid, 'EXECUTE') = (split_part(e.item, '|', 5) = 'exec')
                 FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
                 WHERE p.oid = to_regproc(format('public.%I', split_part(e.item, '|', 1)))), false)
FROM unnest($2::text[]) AS e(item)
UNION ALL
SELECT 'check', e.item,
       coalesce((SELECT k.convalidated
                        AND encode(sha256(convert_to(replace(pg_get_constraintdef(k.oid), 'public.', ''), 'UTF8')), 'hex') = split_part(e.item, '|', 3)
                 FROM pg_constraint k
                 WHERE k.conrelid = to_regclass(format('public.%I', split_part(e.item, '|', 1)))
                   AND k.conname = split_part(e.item, '|', 2) AND k.contype = 'c'), false)
FROM unnest($3::text[]) AS e(item)
UNION ALL
SELECT 'definer', p.proname::text, false
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE p.prosecdef AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'
  AND NOT p.proname = ANY($4::text[])
UNION ALL
SELECT 'execute', p.proname::text, false
FROM pg_proc p
WHERE p.pronamespace = 'public'::regnamespace
  AND has_function_privilege(current_user, p.oid, 'EXECUTE')
  AND NOT p.proname = ANY($5::text[])`;

/**
 * Beyond the public schema, once migration 0007 is among the files. One row per problem, or one row
 * per expected item with ok = true or false:
 *  - schema_create: a schema (not a system one) in which the application role may create objects.
 *  - execute: a function outside public and the system schemas that the application role may execute
 *    although it is not in the allow-list ($1).
 *  - bam: the application role may change pgboss.bam (it may only read it).
 *  - column: the application role may update a locked column of pgboss ($3: table.column).
 *  - function: a pgboss function the application role runs: exists, not SECURITY DEFINER, source hash
 *    (items 'signature|sha256', $2), executable.
 *  - check: pgboss.queue has the validated CHECK that keeps table_name at the shared table ($4 = hash).
 */
const PGBOSS_QUERY = `
SELECT 'schema_create' AS kind, n.nspname::text AS item, false AS ok
FROM pg_namespace n
WHERE n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'
  AND has_schema_privilege(current_user, n.oid, 'CREATE')
UNION ALL
SELECT 'execute', n.nspname || '.' || p.proname, false
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname NOT IN ('information_schema', 'public') AND n.nspname NOT LIKE 'pg\\_%'
  AND has_function_privilege(current_user, p.oid, 'EXECUTE')
  AND NOT (n.nspname || '.' || p.proname) = ANY($1::text[])
UNION ALL
SELECT 'bam', 'pgboss.bam', false
WHERE has_any_column_privilege(current_user, to_regclass('pgboss.bam'), 'UPDATE')
   OR has_any_column_privilege(current_user, to_regclass('pgboss.bam'), 'INSERT')
   OR has_table_privilege(current_user, to_regclass('pgboss.bam'), 'DELETE')
   OR has_table_privilege(current_user, to_regclass('pgboss.bam'), 'TRUNCATE')
UNION ALL
SELECT 'column', e.item, false
FROM unnest($3::text[]) AS e(item)
WHERE has_column_privilege(current_user, format('pgboss.%I', split_part(e.item, '.', 1))::regclass,
                           split_part(e.item, '.', 2), 'UPDATE')
UNION ALL
SELECT 'function', e.item,
       coalesce((SELECT NOT p.prosecdef AND has_function_privilege(current_user, p.oid, 'EXECUTE')
                        AND encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') = split_part(e.item, '|', 2)
                 FROM pg_proc p WHERE p.oid = to_regprocedure(split_part(e.item, '|', 1))), false)
FROM unnest($2::text[]) AS e(item)
UNION ALL
SELECT 'check', 'queue_shared_table_check',
       coalesce((SELECT k.convalidated AND encode(sha256(convert_to(pg_get_constraintdef(k.oid), 'UTF8')), 'hex') = $4
                 FROM pg_constraint k
                 WHERE k.conrelid = to_regclass('pgboss.queue') AND k.conname = 'queue_shared_table_check'
                   AND k.contype = 'c'), false)`;

/** Rights ($1: 'schema.table|PRIVILEGE') the application role holds although it must not. One row each. */
const FORBIDDEN_RIGHTS_QUERY = `
SELECT e.item
FROM unnest($1::text[]) AS e(item)
WHERE CASE WHEN split_part(e.item, '|', 2) IN ('INSERT', 'UPDATE', 'REFERENCES')
           THEN has_any_column_privilege(current_user, to_regclass(split_part(e.item, '|', 1)), split_part(e.item, '|', 2))
           ELSE has_table_privilege(current_user, to_regclass(split_part(e.item, '|', 1)), split_part(e.item, '|', 2))
      END`;

const SECURITY_UNPROTECTED =
  'A security trigger, function or constraint of the schema is missing, switched off or changed. Check the database against the migrations.';

const APPEND_ONLY_UNPROTECTED =
  'A table that must be append-only is not protected: a trigger is missing or disabled, or the database role of this server may change its rows. Check the database against the migrations.';

const ROLE_UNSAFE =
  'The database role of this server may change the schema or has rights beyond the application role. It must not be a superuser, create databases or roles, create objects in the schema or the database, own anything, be a member of another role, have role settings (ALTER ROLE ... SET), or change the migrations table. Check DATABASE_URL and run the role set-up.';

/**
 * Refuses to let the process serve when the database is not in the state the code expects. The
 * messages are fixed texts: they are printed at start-up and must show no secret.
 * Checks, in this order: the role is not allowed to change the schema, the migrations table
 * exists, no applied migration was edited or is unknown, and every file is applied.
 */
export async function assertReadyForService(
  db: Queryable,
  files: readonly MigrationFile[],
): Promise<void> {
  try {
    const role = (await db.query(ROLE_QUERY)).rows[0];
    const unsafe =
      role?.powerful !== false ||
      role.can_create !== false ||
      role.database_rights !== false ||
      role.owns_objects !== false ||
      role.has_memberships !== false ||
      role.has_settings !== false;
    if (unsafe) throw new DatabaseStartupError('role_unsafe', ROLE_UNSAFE);
    const applied = await readAppliedMigrations(db);
    if (applied === undefined) {
      throw new DatabaseStartupError(
        'migrations_table_missing',
        'The migrations table is missing. Run the database migrations first.',
      );
    }
    const migrations = (await db.query(MIGRATIONS_QUERY)).rows[0];
    if (migrations?.can_change !== false || migrations.owns_it !== false) {
      throw new DatabaseStartupError('role_unsafe', ROLE_UNSAFE);
    }
    const { problems, pending } = assessMigrations(files, applied);
    const [problem] = problems;
    if (problem !== undefined) {
      if (problem.kind === 'database_ahead') {
        throw new DatabaseStartupError(
          'migrations_database_ahead',
          'The database has migrations that this version of the server does not have. Start the newer version.',
        );
      }
      if (problem.kind === 'applied_not_contiguous') {
        throw new DatabaseStartupError(
          'migrations_invalid',
          'The migrations table is not consistent. It must not be edited by hand.',
        );
      }
      throw new DatabaseStartupError(
        'migrations_checksum_mismatch',
        'An applied migration differs from its file. Applied migrations must never be edited.',
      );
    }
    if (pending.length > 0) {
      throw new DatabaseStartupError(
        'migrations_unapplied',
        'The database has migrations that are not applied yet. Run the database migrations first.',
      );
    }
    const tables = APPEND_ONLY_REGISTRY.filter((entry) =>
      files.some((f) => f.version === entry.migration.version && f.name === entry.migration.name),
    ).flatMap((entry) => entry.tables);
    if (tables.length > 0) {
      const { rows } = await db.query(APPEND_ONLY_QUERY, [tables, APPEND_ONLY_GUARD_SOURCE_SHA256]);
      const protectedTables = new Set(
        rows
          .filter(
            (r) =>
              r.rows_guarded === true &&
              r.truncate_guarded === true &&
              Number(r.trigger_count) === 2 &&
              r.function_ok === true &&
              r.plain_table === true &&
              r.can_change === false,
          )
          .map((r) => r.table_name),
      );
      if (tables.some((table) => !protectedTables.has(table))) {
        throw new DatabaseStartupError('append_only_unprotected', APPEND_ONLY_UNPROTECTED);
      }
    }
    if (
      files.some(
        (f) => f.version === SECURITY_MIGRATION.version && f.name === SECURITY_MIGRATION.name,
      )
    ) {
      const among = (entry: { migration?: { version: number; name: string } }) =>
        entry.migration === undefined ||
        files.some(
          (f) => f.version === entry.migration?.version && f.name === entry.migration.name,
        );
      const items = {
        triggers: SECURITY_TRIGGERS.filter(among).map((t) =>
          [t.table, t.name, t.function, t.fingerprint].join('|'),
        ),
        functions: SECURITY_FUNCTIONS.map((f) =>
          [
            f.name,
            f.sha256,
            f.definer ? 'definer' : 'invoker',
            f.language,
            f.appExecute ? 'exec' : 'none',
          ].join('|'),
        ),
        checks: SECURITY_CHECKS.filter(among).map((k) => [k.table, k.name, k.sha256].join('|')),
      };
      const { rows } = await db.query(SECURITY_QUERY, [
        items.triggers,
        items.functions,
        items.checks,
        SECURITY_DEFINER_ALLOWED,
        SECURITY_FUNCTIONS.map((f) => f.name),
      ]);
      const expected = items.triggers.length + items.functions.length + items.checks.length;
      if (rows.length !== expected || rows.some((r) => r.ok !== true)) {
        throw new DatabaseStartupError('security_guards_unprotected', SECURITY_UNPROTECTED);
      }
    }
    const forbidden = [
      ...(files.some(
        (f) => f.version === OUTBOX_MIGRATION.version && f.name === OUTBOX_MIGRATION.name,
      )
        ? OUTBOX_FORBIDDEN_RIGHTS
        : []),
      ...(files.some(
        (f) => f.version === PGBOSS_MIGRATION.version && f.name === PGBOSS_MIGRATION.name,
      )
        ? PGBOSS_FORBIDDEN_RIGHTS
        : []),
      ...(files.some(
        (f) =>
          f.version === SESSION_PURGE_MIGRATION.version && f.name === SESSION_PURGE_MIGRATION.name,
      )
        ? SESSION_FORBIDDEN_RIGHTS
        : []),
      ...(files.some(
        (f) => f.version === PLACES_MIGRATION.version && f.name === PLACES_MIGRATION.name,
      )
        ? PLACES_FORBIDDEN_RIGHTS
        : []),
      ...(files.some((f) => f.version === PLAY_MIGRATION.version && f.name === PLAY_MIGRATION.name)
        ? PLAY_FORBIDDEN_RIGHTS
        : []),
    ];
    if (forbidden.length > 0) {
      const { rows } = await db.query(FORBIDDEN_RIGHTS_QUERY, [forbidden]);
      if (rows.length > 0)
        throw new DatabaseStartupError('security_guards_unprotected', SECURITY_UNPROTECTED);
    }
    if (
      files.some((f) => f.version === PGBOSS_MIGRATION.version && f.name === PGBOSS_MIGRATION.name)
    ) {
      const functions = PGBOSS_FUNCTIONS.map((f) => [f.signature, f.sha256].join('|'));
      const { rows } = await db.query(PGBOSS_QUERY, [
        [...OTHER_SCHEMA_EXECUTABLE],
        functions,
        [...PGBOSS_LOCKED_COLUMNS],
        PGBOSS_QUEUE_CHECK_SHA256,
      ]);
      if (rows.length !== functions.length + 1 || rows.some((r) => r.ok !== true)) {
        throw new DatabaseStartupError('security_guards_unprotected', SECURITY_UNPROTECTED);
      }
    }
  } catch (err) {
    if (err instanceof DatabaseStartupError) throw err;
    if (sqlStateOf(err) === '42501') {
      throw new DatabaseStartupError(
        'migrations_invalid',
        'The database role of this server cannot read the migrations table. Run the role set-up.',
      );
    }
    throw new DatabaseStartupError(
      'unreachable',
      'The database cannot be reached or does not answer. Check DATABASE_URL and that PostgreSQL runs.',
    );
  }
}
