import { MIGRATIONS_TABLE } from './constants.js';
import { DatabaseStartupError } from './errors.js';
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
