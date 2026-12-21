import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendOnlyViolations } from './invariants.js';
import { bootstrapRoles } from '../../src/db/roles/bootstrap.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

let sandbox: Sandbox;
beforeAll(async () => {
  sandbox = await Sandbox.create();
  const dir = await sandbox.migrationsDir({
    '0001_items.sql': `CREATE TABLE items (id serial PRIMARY KEY, name text NOT NULL);
-- Default privileges give the app role SELECT and INSERT only. This table needs more, so it says so.
GRANT UPDATE, DELETE ON items TO ${sandbox.appRole};
CREATE TABLE plain (id int PRIMARY KEY, note text);
CREATE FUNCTION answer() RETURNS int LANGUAGE sql AS 'SELECT 42';`,
  });
  await sandbox.migrate(dir);
});
afterAll(async () => {
  await sandbox.destroy();
});

const asApp = <T>(work: (c: import('pg').Client) => Promise<T>) =>
  sandbox.as(sandbox.appUrl(), work);
const asMigrator = <T>(work: (c: import('pg').Client) => Promise<T>) =>
  sandbox.as(sandbox.migratorUrl(), work);

describe('the application role', () => {
  it('is not a superuser and has none of the powerful attributes', async () => {
    const [row] = await asApp(
      async (c) =>
        (
          await c.query(
            `SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit
       FROM pg_roles WHERE rolname = current_user`,
          )
        ).rows as Record<string, boolean>[],
    );
    expect(row).toEqual({
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolbypassrls: false,
      rolinherit: false,
    });
  });

  it('can SELECT, INSERT, UPDATE and DELETE rows, and use the sequence of a serial column', async () => {
    await asApp(async (c) => {
      const inserted = await c.query(`INSERT INTO items (name) VALUES ('a') RETURNING id`);
      const id = (inserted.rows[0] as { id: number }).id;
      await c.query(`UPDATE items SET name = 'b' WHERE id = $1`, [id]);
      const read = await c.query('SELECT name FROM items WHERE id = $1', [id]);
      expect(read.rows).toEqual([{ name: 'b' }]);
      const removed = await c.query('DELETE FROM items WHERE id = $1', [id]);
      expect(removed.rowCount).toBe(1);
      expect((await c.query('SELECT answer() AS a')).rows).toEqual([{ a: 42 }]);
    });
  });

  it.each([
    ['CREATE TABLE', 'CREATE TABLE sneaky (id int)'],
    ['CREATE TABLE AS', 'CREATE TABLE sneaky AS SELECT 1 AS id'],
    ['CREATE TEMP TABLE', 'CREATE TEMP TABLE sneaky (id int)'],
    ['CREATE SCHEMA', 'CREATE SCHEMA sneaky'],
    ['CREATE VIEW', 'CREATE VIEW sneaky AS SELECT 1 AS id'],
    ['CREATE FUNCTION', `CREATE FUNCTION sneaky() RETURNS int LANGUAGE sql AS 'SELECT 1'`],
    ['CREATE INDEX', 'CREATE INDEX sneaky ON items (name)'],
    [
      'CREATE TRIGGER',
      'CREATE TRIGGER sneaky BEFORE INSERT ON items FOR EACH ROW EXECUTE FUNCTION answer()',
    ],
    ['ALTER TABLE ADD COLUMN', 'ALTER TABLE items ADD COLUMN sneaky int'],
    ['ALTER TABLE DISABLE TRIGGER', 'ALTER TABLE items DISABLE TRIGGER ALL'],
    ['ALTER TABLE OWNER', 'ALTER TABLE items OWNER TO CURRENT_USER'],
    ['DROP TABLE', 'DROP TABLE items'],
    ['DROP SCHEMA', 'DROP SCHEMA public CASCADE'],
    ['TRUNCATE', 'TRUNCATE items'],
    ['COMMENT', `COMMENT ON TABLE items IS 'x'`],
    ['CREATE EXTENSION', 'CREATE EXTENSION IF NOT EXISTS pgcrypto'],
    ['CREATE ROLE', 'CREATE ROLE sneaky'],
    ['CREATE DATABASE', 'CREATE DATABASE sneaky'],
  ])('cannot %s', async (_name, statement) => {
    const state = await asApp((c) => sqlStateOfFailure(c.query(statement)));
    expect(state).toBe('42501');
  });

  it('cannot become the migration role', async () => {
    const state = await asApp((c) =>
      sqlStateOfFailure(c.query(`SET ROLE "${sandbox.migratorRole}"`)),
    );
    expect(state).toBe('42501');
  });

  it('owns no table and has no CREATE on schema public', async () => {
    const [row] = await asApp(
      async (c) =>
        (
          await c.query(
            `SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS can_create,
              has_schema_privilege(current_user, 'public', 'USAGE') AS can_use,
              has_database_privilege(current_user, current_database(), 'TEMPORARY') AS can_temp,
              (SELECT count(*)::int FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) AS owned`,
          )
        ).rows as Record<string, unknown>[],
    );
    expect(row).toEqual({ can_create: false, can_use: true, can_temp: false, owned: 0 });
  });

  it('has only what a migration granted: SELECT and INSERT by default, more only table by table', async () => {
    const rights = (table: string) =>
      asApp(async (c) => {
        const { rows } = await c.query(
          `SELECT string_agg(p, ',' ORDER BY p) AS granted FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p
           WHERE has_table_privilege(current_user, $1, p)`,
          [table],
        );
        return (rows[0] as { granted: string }).granted;
      });
    expect(await rights('plain')).toBe('INSERT,SELECT');
    expect(await rights('items')).toBe('DELETE,INSERT,SELECT,UPDATE');
  });

  it('cannot UPDATE or DELETE on a table whose migration granted nothing', async () => {
    await asApp((c) => c.query("INSERT INTO plain VALUES (1, 'x')"));
    expect(await asApp((c) => sqlStateOfFailure(c.query("UPDATE plain SET note = 'y'")))).toBe(
      '42501',
    );
    expect(await asApp((c) => sqlStateOfFailure(c.query('DELETE FROM plain')))).toBe('42501');
  });
});

describe('the migration role', () => {
  it('is not a superuser, cannot create roles or databases, and can change the schema', async () => {
    const [attributes] = await asMigrator((c) =>
      rowsOf(
        c,
        `SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
      ),
    );
    expect(attributes).toEqual({
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolbypassrls: false,
    });
    expect(await asMigrator((c) => sqlStateOfFailure(c.query('CREATE ROLE sneaky')))).toBe('42501');
    expect(await asMigrator((c) => sqlStateOfFailure(c.query('CREATE DATABASE sneaky')))).toBe(
      '42501',
    );

    await asMigrator(async (c) => {
      await c.query('CREATE TABLE scratch (id int)');
      await c.query('ALTER TABLE scratch ADD COLUMN note text');
      await c.query('CREATE INDEX scratch_note ON scratch (note)');
      await c.query('TRUNCATE scratch');
      await c.query('DROP TABLE scratch');
    });
  });
});

describe('PUBLIC and other roles', () => {
  it('PUBLIC has no right on the database or on schema public (stated, not assumed)', async () => {
    const admin = await sandbox.superClient();
    try {
      const { rows } = await admin.query(
        `SELECT
           (SELECT count(*)::int FROM pg_namespace n, aclexplode(n.nspacl) a
             WHERE n.nspname = 'public' AND a.grantee = 0) AS schema_grants,
           (SELECT count(*)::int FROM pg_database d, aclexplode(d.datacl) a
             WHERE d.datname = current_database() AND a.grantee = 0) AS database_grants`,
      );
      expect(rows).toEqual([{ schema_grants: 0, database_grants: 0 }]);
    } finally {
      await admin.end();
    }
  });

  it('a role that nobody granted anything to cannot even connect', async () => {
    const admin = await sandbox.superClient();
    try {
      await admin.query(
        `CREATE ROLE ${sandbox.outsiderRole} LOGIN PASSWORD '${sandbox.outsiderPassword}'`,
      );
    } finally {
      await admin.end();
    }
    const t = sandbox.target;
    const outsiderUrl = `postgres://${sandbox.outsiderRole}:${sandbox.outsiderPassword}@${t.host}:${t.port}/${sandbox.database}`;
    const state = await sandbox
      .as(outsiderUrl, (c) => c.query('SELECT 1'))
      .catch((e: { code?: string }) => e.code);
    expect(state).toBe('42501');
  });

  it('the application role cannot grant anything to PUBLIC', async () => {
    await asApp((c) => c.query('GRANT ALL ON items TO PUBLIC'));
    const admin = await sandbox.superClient();
    try {
      const { rows } = await admin.query(
        `SELECT count(*)::int AS n FROM pg_class c, aclexplode(c.relacl) a
          WHERE c.relname = 'items' AND a.grantee = 0`,
      );
      expect(rows).toEqual([{ n: 0 }]);
    } finally {
      await admin.end();
    }
  });

  it('functions made by the migration role are not executable by PUBLIC', async () => {
    const admin = await sandbox.superClient();
    try {
      const { rows } = await admin.query(
        `SELECT has_function_privilege($1, 'answer()', 'EXECUTE') AS app,
                (SELECT count(*)::int FROM pg_proc p, aclexplode(p.proacl) a
                  WHERE p.proname = 'answer' AND a.grantee = 0) AS public_grants`,
        [sandbox.appRole],
      );
      expect(rows).toEqual([{ app: true, public_grants: 0 }]);
    } finally {
      await admin.end();
    }
  });
});

describe('the role set-up command', () => {
  it('is re-runnable and keeps the rights', async () => {
    await sandbox.bootstrap();
    await sandbox.bootstrap();
    await asApp(async (c) => {
      await c.query(`INSERT INTO items (name) VALUES ('again')`);
    });
    expect(await asApp((c) => sqlStateOfFailure(c.query('CREATE TABLE sneaky (id int)')))).toBe(
      '42501',
    );
  });

  it('gives tables that are created later SELECT and INSERT only (append-only until a migration says more)', async () => {
    await asMigrator((c) => c.query('CREATE TABLE later (id int PRIMARY KEY)'));
    await asApp((c) => c.query('INSERT INTO later VALUES (1)'));
    for (const statement of ['UPDATE later SET id = 2', 'DELETE FROM later', 'TRUNCATE later']) {
      expect(await asApp((c) => sqlStateOfFailure(c.query(statement))), statement).toBe('42501');
    }
    const admin = await sandbox.superClient();
    try {
      expect(await appendOnlyViolations(admin, sandbox.appRole, ['later', 'plain'])).toEqual([]);
    } finally {
      await admin.end();
    }
  });

  it('does not change a table that a migration tightened or loosened, however often it runs', async () => {
    await asMigrator((c) => c.query('CREATE TABLE ledger (id int PRIMARY KEY)'));
    await asMigrator((c) => c.query(`GRANT UPDATE, DELETE ON ledger TO ${sandbox.appRole}`));
    await asMigrator((c) => c.query(`REVOKE UPDATE, DELETE ON ledger FROM ${sandbox.appRole}`));
    await asMigrator((c) => c.query(`GRANT UPDATE ON plain TO ${sandbox.appRole}`));
    await sandbox.bootstrap();
    await sandbox.bootstrap();
    await asApp((c) => c.query('INSERT INTO ledger VALUES (1)'));
    expect(await asApp((c) => sqlStateOfFailure(c.query('UPDATE ledger SET id = 2')))).toBe(
      '42501',
    );
    expect(await asApp((c) => sqlStateOfFailure(c.query('DELETE FROM ledger')))).toBe('42501');
    // The extra right on another table is also left as the migration made it.
    await expect(asApp((c) => c.query("UPDATE plain SET note = 'z'"))).resolves.toBeDefined();
    await asMigrator((c) => c.query(`REVOKE UPDATE ON plain FROM ${sandbox.appRole}`));
  });

  it('the catalog check finds a right that should not be there, even on one column', async () => {
    await asMigrator((c) => c.query('CREATE TABLE sloppy (id int PRIMARY KEY, note text)'));
    await asMigrator((c) => c.query(`GRANT UPDATE (note) ON sloppy TO ${sandbox.appRole}`));
    await asMigrator((c) => c.query('CREATE TABLE trigger_happy (id int PRIMARY KEY)'));
    await asMigrator((c) =>
      c.query(`GRANT TRIGGER, REFERENCES ON trigger_happy TO ${sandbox.appRole}`),
    );
    const admin = await sandbox.superClient();
    try {
      const problems = await appendOnlyViolations(admin, sandbox.appRole, [
        'sloppy',
        'trigger_happy',
      ]);
      expect(problems).toEqual([
        `sloppy: ${sandbox.appRole} has UPDATE`,
        `trigger_happy: ${sandbox.appRole} has TRIGGER`,
        `trigger_happy: ${sandbox.appRole} has REFERENCES`,
      ]);
    } finally {
      await admin.end();
    }
  });

  it('changes a password: the old one stops working and the new one works', async () => {
    const fresh = randomBytes(20).toString('hex');
    await sandbox.bootstrap({ appPassword: fresh });
    const oldLogin = await sandbox
      .as(sandbox.appUrl(), (c) => c.query('SELECT 1'))
      .catch((e: { code?: string }) => e.code);
    expect(oldLogin).toBe('28P01');
    await expect(
      sandbox.as(sandbox.appUrl(fresh), (c) => c.query('SELECT 1')),
    ).resolves.toBeDefined();
    await sandbox.bootstrap();
    await expect(sandbox.as(sandbox.appUrl(), (c) => c.query('SELECT 1'))).resolves.toBeDefined();
  });

  it('stores a SCRAM verifier, not the password', async () => {
    const admin = await sandbox.superClient();
    try {
      const { rows } = await admin.query('SELECT rolpassword FROM pg_authid WHERE rolname = $1', [
        sandbox.appRole,
      ]);
      const stored = (rows[0] as { rolpassword: string }).rolpassword;
      expect(stored.startsWith('SCRAM-SHA-256$4096:')).toBe(true);
      expect(stored).not.toContain(sandbox.appPassword);
    } finally {
      await admin.end();
    }
  });

  it('two runs at the same time do not fail', async () => {
    await expect(
      Promise.all([sandbox.bootstrap(), sandbox.bootstrap(), sandbox.bootstrap()]),
    ).resolves.toBeDefined();
  });

  it('empties role settings, memberships and the connection limit that someone added by hand', async () => {
    const admin = await sandbox.superClient();
    try {
      await admin.query(`ALTER ROLE ${sandbox.appRole} SET statement_timeout = 0`);
      await admin.query(
        `ALTER ROLE ${sandbox.appRole} IN DATABASE ${sandbox.database} SET search_path = evil`,
      );
      await admin.query(`ALTER ROLE ${sandbox.appRole} CONNECTION LIMIT 1`);
      await admin.query(`GRANT ${sandbox.migratorRole} TO ${sandbox.appRole}`);
      await sandbox.bootstrap();
      const { rows } = await admin.query(
        `SELECT (SELECT count(*)::int FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole WHERE r.rolname = $1) AS settings,
                (SELECT rolconnlimit FROM pg_roles WHERE rolname = $1) AS connlimit,
                (SELECT count(*)::int FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1) AS memberships`,
        [sandbox.appRole],
      );
      expect(rows).toEqual([{ settings: 0, connlimit: -1, memberships: 0 }]);
    } finally {
      await admin.end();
    }
  });

  it('refuses a built-in role name and a role that is a superuser', async () => {
    const reserved = {
      ...sandbox.bootstrapConfig(),
      app: { ...sandbox.bootstrapConfig().app, role: 'pg_monitor' },
    };
    await expect(bootstrapRoles(reserved)).rejects.toThrow('Role set-up refused');
    const admin = await sandbox.superClient();
    try {
      await admin.query(`CREATE ROLE ${sandbox.outsiderRole}_s SUPERUSER`);
      const superuserRole = {
        ...sandbox.bootstrapConfig(),
        app: { ...sandbox.bootstrapConfig().app, role: `${sandbox.outsiderRole}_s` },
      };
      await expect(bootstrapRoles(superuserRole)).rejects.toThrow('Role set-up refused');
      const { rows } = await admin.query('SELECT rolsuper FROM pg_roles WHERE rolname = $1', [
        `${sandbox.outsiderRole}_s`,
      ]);
      expect(rows).toEqual([{ rolsuper: true }]);
    } finally {
      await admin.query(`DROP ROLE IF EXISTS ${sandbox.outsiderRole}_s`);
      await admin.end();
    }
  });

  it('closes the maintenance databases to PUBLIC too', async () => {
    const admin = await sandbox.superClient();
    try {
      const { rows } = await admin.query(
        `SELECT d.datname FROM pg_database d, aclexplode(d.datacl) a
         WHERE d.datname IN ('postgres', 'template1') AND a.grantee = 0`,
      );
      expect(rows).toEqual([]);
    } finally {
      await admin.end();
    }
  });
});
