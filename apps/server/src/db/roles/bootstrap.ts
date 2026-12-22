import { Client } from 'pg';
import type { BootstrapConfig } from '../config.js';
import { JOB_SCHEMA, ROLES_LOCK_KEY } from '../constants.js';
import { formatSql, type Queryable } from '../sql-format.js';
import { scramVerifier } from './scram.js';

const ROLE_ATTRIBUTES =
  'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT -1';

async function run(db: Queryable, template: string, ...args: string[]): Promise<void> {
  await db.query(await formatSql(db, template, ...args));
}

async function upsertRole(
  db: Queryable,
  role: string,
  password: string,
  database: string,
): Promise<void> {
  const existing = await db.query('SELECT rolsuper FROM pg_roles WHERE rolname = $1', [role]);
  const row = existing.rows[0] as { rolsuper?: boolean } | undefined;
  if (role.startsWith('pg_') || row?.rolsuper === true) {
    // Never turn an existing superuser or a built-in role into an ordinary one by accident.
    throw new Error('Role set-up refused: a role name is reserved or belongs to a superuser');
  }
  const verb = row === undefined ? 'CREATE' : 'ALTER';
  // A pre-hashed password: see scram.ts.
  await run(
    db,
    `${verb} ROLE %I WITH ${ROLE_ATTRIBUTES} PASSWORD %L`,
    role,
    scramVerifier(password),
  );
  // Settings stored on the role (search_path, statement_timeout, ...) would override ours.
  await run(db, 'ALTER ROLE %I RESET ALL', role);
  await run(db, 'ALTER ROLE %I IN DATABASE %I RESET ALL', role, database);
  // The role is a member of nothing, so it has no right that this file does not list.
  const memberships = await db.query(
    `SELECT g.rolname FROM pg_auth_members m
     JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member
     WHERE r.rolname = $1`,
    [role],
  );
  for (const { rolname } of memberships.rows as { rolname: string }[]) {
    await run(db, 'REVOKE %I FROM %I', rolname, role);
  }
}

/**
 * Creates or updates the migration role and the application role and the rights each has in the
 * database named by `config`. Safe to run again: it changes passwords to the current values, puts
 * every right back, empties role settings and memberships, and never grants anything on tables
 * that exist already (default privileges apply to objects created later only, so a table that a
 * migration tightened stays as it is).
 *
 * The rights, in one place:
 * - PUBLIC has nothing: no CONNECT, no TEMPORARY on the database, no USAGE and no CREATE on
 *   schema public. PostgreSQL 15 stopped granting CREATE to PUBLIC; the REVOKE here states it
 *   explicitly, so that it also holds for a database that was restored from an older cluster.
 * - The migration role may connect and has USAGE and CREATE on schema public. It owns what it
 *   creates, and it is not a superuser.
 * - The empty schema `pgboss` belongs to the migration role (migration 0007 fills it).
 * - The application role may connect and has USAGE on schema public. It has no CREATE, owns no
 *   table, and gets only SELECT and INSERT on every table the migration role creates later, through
 *   default privileges: a new table is append-only for it. A migration that needs UPDATE or DELETE
 *   grants them explicitly, table by table. The default is never a reason to skip a REVOKE.
 */
export async function bootstrapRoles(config: BootstrapConfig): Promise<void> {
  const client = new Client({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.superuser,
    password: config.superuserPassword.reveal(),
    ...(config.verifyFull === true ? { ssl: { rejectUnauthorized: true } } : {}),
    application_name: 'club-bootstrap-roles',
  });
  await client.connect();
  const app = config.app.role;
  const migrator = config.migrator.role;
  const database = config.database;
  try {
    await client.query('BEGIN');
    // Two runs at once would race on CREATE ROLE.
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [ROLES_LOCK_KEY]);
    await upsertRole(client, migrator, config.migrator.password.reveal(), database);
    await upsertRole(client, app, config.app.password.reveal(), database);

    await run(client, 'REVOKE ALL ON DATABASE %I FROM PUBLIC', database);
    // Nobody else needs the maintenance databases either (the superuser ignores this).
    await client.query('REVOKE ALL ON DATABASE postgres FROM PUBLIC');
    await client.query('REVOKE ALL ON DATABASE template1 FROM PUBLIC');
    await run(client, 'GRANT CONNECT ON DATABASE %I TO %I, %I', database, migrator, app);

    await client.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
    await run(client, 'REVOKE ALL ON SCHEMA public FROM %I, %I', migrator, app);
    await run(client, 'GRANT USAGE, CREATE ON SCHEMA public TO %I', migrator);
    await run(client, 'GRANT USAGE ON SCHEMA public TO %I', app);

    // pg-boss's schema (migration 0007). Creating a schema needs CREATE on the database, which the
    // migration role does not have and should not get; the superuser makes the empty schema and
    // gives it to the migration role, which then fills it.
    const owner = await client.query(
      'SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = $1',
      [JOB_SCHEMA],
    );
    const current = (owner.rows[0] as { owner?: string } | undefined)?.owner;
    if (current === undefined) {
      await run(client, 'CREATE SCHEMA %I AUTHORIZATION %I', JOB_SCHEMA, migrator);
    } else if (current !== migrator) {
      throw new Error(
        `Role set-up refused: schema ${JOB_SCHEMA} exists and belongs to another role`,
      );
    }
    await run(client, 'REVOKE ALL ON SCHEMA %I FROM PUBLIC', JOB_SCHEMA);

    // Default privileges apply to objects the migration role creates from now on.
    const defaults = 'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public';
    await run(client, `${defaults} REVOKE ALL ON TABLES FROM %I`, migrator, app);
    await run(client, `${defaults} GRANT SELECT, INSERT ON TABLES TO %I`, migrator, app);
    await run(client, `${defaults} REVOKE ALL ON SEQUENCES FROM %I`, migrator, app);
    await run(client, `${defaults} GRANT USAGE, SELECT ON SEQUENCES TO %I`, migrator, app);
    await run(client, `${defaults} REVOKE ALL ON FUNCTIONS FROM %I`, migrator, app);
    await run(client, `${defaults} GRANT EXECUTE ON FUNCTIONS TO %I`, migrator, app);
    // Functions are executable by PUBLIC unless this says otherwise (it is not schema-specific).
    await run(
      client,
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC',
      migrator,
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await client.end().catch(() => undefined);
  }
}
