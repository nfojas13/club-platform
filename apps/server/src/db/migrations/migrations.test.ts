import { describe, expect, it } from 'vitest';
import { MigrationError } from '../errors.js';
import { checksumOf, parseMigrationFiles, type MigrationFile } from './files.js';
import { blankSql, lintMigration, scanSql } from './lint.js';
import { assessMigrations } from './plan.js';
import { migrationProblemError } from './runner.js';

const file = (filename: string, sql = 'SELECT 1;') => ({ filename, sql });

function failure(files: ReturnType<typeof file>[]): MigrationError {
  try {
    parseMigrationFiles(files);
  } catch (err) {
    return err as MigrationError;
  }
  throw new Error('expected a failure');
}

describe('parseMigrationFiles', () => {
  it('sorts by number and numbers the migrations from 1', () => {
    const parsed = parseMigrationFiles([file('0002_b.sql'), file('0001_a.sql')]);
    expect(parsed.map((f) => [f.version, f.name])).toEqual([
      [1, 'a'],
      [2, 'b'],
    ]);
  });

  it('accepts no files', () => {
    expect(parseMigrationFiles([])).toEqual([]);
  });

  it('refuses a gap, with the missing number in the message', () => {
    const error = failure([file('0001_a.sql'), file('0003_c.sql')]);
    expect(error.code).toBe('files_invalid');
    expect(error.message).toContain('0002 is missing');
  });

  it('refuses a first file that is not number 1', () => {
    expect(failure([file('0002_b.sql')]).message).toContain('0001 is missing');
  });

  it('refuses duplicate numbers', () => {
    const error = failure([file('0001_a.sql'), file('0001_b.sql')]);
    expect(error.message).toContain('same number');
  });

  it.each([
    '1_a.sql',
    '0001a.sql',
    '0001_A.sql',
    '0001_.sql',
    '00001_a.sql',
    '0001_a b.sql',
    'x.sql',
  ])('refuses the file name %s', (name) => {
    expect(failure([file(name)]).code).toBe('files_invalid');
  });
});

describe('checksumOf', () => {
  it('is a SHA-256 hex digest and changes with any edit', () => {
    expect(checksumOf('a')).toMatch(/^[0-9a-f]{64}$/);
    expect(checksumOf('a')).not.toBe(checksumOf('a '));
  });

  it('hashes the exact text: any change, including line endings, changes it', () => {
    expect(checksumOf('a\nb')).not.toBe(checksumOf('a\r\nb'));
    expect(checksumOf('a\nb')).toBe(checksumOf('a\nb'));
  });
});

describe('assessMigrations', () => {
  const files = parseMigrationFiles([
    file('0001_a.sql', 'one'),
    file('0002_b.sql', 'two'),
    file('0003_c.sql', 'three'),
  ]);
  const row = (f: MigrationFile) => ({ version: f.version, name: f.name, checksum: f.checksum });

  it('plans every file on an empty database, in order', () => {
    const { problems, pending } = assessMigrations(files, []);
    expect(problems).toEqual([]);
    expect(pending.map((f) => f.version)).toEqual([1, 2, 3]);
  });

  it('plans only what is not applied', () => {
    const { problems, pending } = assessMigrations(files, files.slice(0, 2).map(row));
    expect(problems).toEqual([]);
    expect(pending.map((f) => f.version)).toEqual([3]);
  });

  it('has nothing to do when everything is applied', () => {
    expect(assessMigrations(files, files.map(row))).toEqual({ problems: [], pending: [] });
  });

  it('finds an edited file, whatever the order of the rows', () => {
    const edited = parseMigrationFiles([
      file('0001_a.sql', 'one'),
      file('0002_b.sql', 'two EDITED'),
      file('0003_c.sql', 'three'),
    ]);
    const { problems } = assessMigrations(edited, files.map(row).reverse());
    expect(problems).toEqual([{ kind: 'checksum_mismatch', filename: '0002_b.sql' }]);
  });

  it('finds a renamed file', () => {
    const renamed = parseMigrationFiles([file('0001_other.sql', 'one')]);
    expect(assessMigrations(renamed, [row(files[0]!)]).problems).toEqual([
      { kind: 'name_mismatch', filename: '0001_other.sql' },
    ]);
  });

  it('finds a database that is ahead of the files', () => {
    const { problems } = assessMigrations(files.slice(0, 1), files.map(row));
    expect(problems).toEqual([{ kind: 'database_ahead', versions: [2, 3] }]);
  });

  it('finds applied numbers with a gap', () => {
    const { problems } = assessMigrations(files, [row(files[0]!), row(files[2]!)]);
    expect(problems).toContainEqual({ kind: 'applied_not_contiguous' });
  });
});

describe('migrationProblemError', () => {
  it('says what to do and never contains a checksum', () => {
    const error = migrationProblemError({ kind: 'checksum_mismatch', filename: '0001_a.sql' });
    expect(error.code).toBe('checksum_mismatch');
    expect(error.message).toContain('0001_a.sql');
    expect(error.message).toContain('add a new one');
    expect(error.message).not.toMatch(/[0-9a-f]{64}/);
  });
});

describe('lintMigration', () => {
  it.each([
    'CREATE TABLE a (id int);',
    "-- COMMIT; BEGIN;\nCREATE TABLE a (note text DEFAULT 'COMMIT; ROLLBACK');",
    '/* COMMIT; /* nested */ SET ROLE x; */ SELECT 1;',
    'CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $body$ BEGIN PERFORM 1; COMMIT; END $body$;',
    "DO $$ BEGIN SET LOCAL lock_timeout = '1s'; END $$;",
    'SET LOCAL search_path = public;\nSET TRANSACTION ISOLATION LEVEL SERIALIZABLE;',
    'SET CONSTRAINTS ALL DEFERRED;',
    'CREATE TABLE "commit" (id int);',
    "SELECT E'it''s; COMMIT';",
    'CREATE TABLE ender (begin_at int, end_at int);',
  ])('accepts %s', (sql) => {
    expect(lintMigration(sql)).toBeUndefined();
  });

  it.each([
    ['BEGIN;', 'BEGIN'],
    ['begin transaction;', 'BEGIN'],
    ['START TRANSACTION;', 'BEGIN'],
    ['CREATE TABLE a (id int);\nCOMMIT;', 'COMMIT'],
    ['END;', 'COMMIT'],
    ['rollback', 'ROLLBACK'],
    ['ABORT;', 'ROLLBACK'],
    ['SAVEPOINT x;', 'SAVEPOINT'],
    ['RELEASE SAVEPOINT x;', 'SAVEPOINT'],
    ["PREPARE TRANSACTION 'x';", 'PREPARE TRANSACTION'],
    ['CREATE INDEX CONCURRENTLY i ON t (a);', 'CONCURRENTLY'],
    ['create unique index concurrently i on t (a);', 'CONCURRENTLY'],
    ['DROP INDEX CONCURRENTLY i;', 'CONCURRENTLY'],
    ['REINDEX TABLE CONCURRENTLY t;', 'CONCURRENTLY'],
    ['SET search_path = x;', 'session-level SET'],
    ['SET SESSION lock_timeout = 0;', 'session-level SET'],
    ['SET ROLE x;', 'SET ROLE'],
    ['SET SESSION AUTHORIZATION x;', 'SET SESSION AUTHORIZATION'],
    ['RESET ALL;', 'RESET'],
    ['RESET lock_timeout;', 'RESET'],
    ['DISCARD ALL;', 'DISCARD'],
    ["SELECT set_config('search_path', 'x', false);", 'set_config'],
    ['ALTER ROLE x SET search_path = y;', 'ALTER'],
    ['SELECT 1;\n/* hidden */ COMMIT;', 'COMMIT'],
    ["SELECT 'a';COMMIT", 'COMMIT'],
    ['CREATE TABLE a (id int);\r\nSELECT 1;', 'carriage return'],
    ['\uFEFFSELECT 1;', 'byte-order mark'],
  ])('refuses %j', (sql, what) => {
    expect(lintMigration(sql)).toContain(what);
  });

  it('is applied by parseMigrationFiles with a message that says nothing was applied', () => {
    const error = failure([file('0001_a.sql', 'CREATE TABLE x (id int);\nCOMMIT;')]);
    expect(error.code).toBe('files_invalid');
    expect(error.message).toContain("Migration '0001_a.sql'");
    expect(error.message).toContain('Nothing was applied');
  });
});

describe('blankSql', () => {
  it('keeps the length and line breaks, and blanks what is not code', () => {
    const sql = 'SELECT \'a;b\' /* c */ -- d\n, $t$ e ; $t$, "f";';
    const blank = blankSql(sql);
    expect(blank).toHaveLength(sql.length);
    expect(blank).toContain('\n');
    expect(blank.replace(/\s+/g, '')).toBe('SELECT,,;');
  });
});

describe('lintMigration: quoting tricks', () => {
  it.each([
    // A word that ends in e is not an escape-string prefix: the backslash is a plain character.
    ["CREATE TABLE leak(i int); SELECT name'\\'; COMMIT; SELECT '';", 'COMMIT'],
    ["SELECT 'a' LIKE'\\'; COMMIT; SELECT '';", 'COMMIT'],
    ["SELECT type'\\'; COMMIT; SELECT '';", 'COMMIT'],
    ["SELECT x1e'\\'; COMMIT; SELECT '';", 'COMMIT'],
    ["SELECT é'\\'; COMMIT; SELECT '';", 'COMMIT'],
    ["SELECT _e'\\'; COMMIT; SELECT '';", 'COMMIT'],
    // A real escape string ends at the quote after the escaped one.
    ["SELECT e'\\''; COMMIT;", 'COMMIT'],
    ["SELECT E'\\''; COMMIT; SELECT 1;", 'COMMIT'],
    ["SELECT (E'\\''); COMMIT;", 'COMMIT'],
    // Other prefixes: the backslash is not an escape.
    ["SELECT U&'\\'; COMMIT; SELECT '';", 'COMMIT'],
    ["SELECT B'\\'; COMMIT; SELECT '';", 'COMMIT'],
    ["SELECT X'\\'; COMMIT; SELECT '';", 'COMMIT'],
    ["SELECT N'\\'; COMMIT; SELECT '';", 'COMMIT'],
    ['SELECT $a$ $b$ $a$; COMMIT;', 'COMMIT'],
    ['SELECT $a$ x $a$; SELECT $b$ y $b$; COMMIT;', 'COMMIT'],
    // Not sure what the file means: refuse.
    ["SELECT 'abc;", 'not closed'],
    ["SELECT E'abc\\';", 'not closed'],
    ['SELECT 1; /* open', 'not closed'],
    ['SELECT "open;', 'not closed'],
    ['SELECT $a$ open;', 'not closed'],
  ])('refuses %j', (sql, what) => {
    expect(lintMigration(sql)).toContain(what);
  });

  it.each([
    "SELECT E'\\'; COMMIT;';",
    "SELECT e'it\\'s; COMMIT';",
    "SELECT U&'d\\0061t\\+000061; COMMIT';",
    "SELECT B'101', X'1F', N'abc; COMMIT';",
    'SELECT $a$ x $b$ COMMIT; $b$ y $a$;',
    "SELECT $1, 'a'||'b', 1 FROM t WHERE x = $2;",
    'CREATE TABLE "a;COMMIT" (id int);',
  ])('accepts %j', (sql) => {
    expect(lintMigration(sql)).toBeUndefined();
  });
});

describe('lintMigration: rules about the runner and about rights', () => {
  it.each([
    ['DELETE FROM schema_migrations;', 'schema_migrations'],
    ['DROP TABLE "schema_migrations";', 'schema_migrations'],
    ['DO $$ BEGIN DELETE FROM public.schema_migrations; END $$;', 'schema_migrations'],
    ['GRANT SELECT ON items TO PUBLIC;', 'GRANT to PUBLIC'],
    ['grant select on items to app, public;', 'GRANT to PUBLIC'],
    [
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO app;',
      'ALTER DEFAULT PRIVILEGES',
    ],
    [
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';",
      'SECURITY DEFINER',
    ],
    [
      'CREATE OR REPLACE PROCEDURE p() SECURITY DEFINER LANGUAGE sql AS $$ SELECT 1 $$;',
      'SECURITY DEFINER',
    ],
    ['SET LOCAL ROLE postgres;', 'SET ROLE'],
    ['SET LOCAL SESSION AUTHORIZATION postgres;', 'SET SESSION AUTHORIZATION'],
    ['SELECT "set_config"($$a$$, $$b$$, false);', 'set_config'],
    ["SELECT 'set_config';", 'set_config'],
    ["DO $$ BEGIN PERFORM set_config('a', 'b', false); END $$;", 'set_config'],
  ])('refuses %j', (sql, what) => {
    expect(lintMigration(sql)).toContain(what);
  });

  it.each([
    'GRANT UPDATE, DELETE ON items TO club_app;',
    'GRANT USAGE ON SCHEMA public TO club_app;',
    'REVOKE ALL ON items FROM PUBLIC;',
    "CREATE FUNCTION purge_login_attempts() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS 'SELECT 1';",
    "CREATE FUNCTION f() RETURNS int LANGUAGE sql SECURITY INVOKER AS 'SELECT 1';",
    '-- the runner keeps schema_migrations\nSELECT 1;',
  ])('accepts %j', (sql) => {
    expect(lintMigration(sql)).toBeUndefined();
  });
});

describe('scanSql properties', () => {
  // A small seeded generator, so that a failure can be reproduced.
  function random(seed: number): () => number {
    let state = seed;
    return () => {
      state = (state * 1664525 + 1013904223) % 4294967296;
      return state / 4294967296;
    };
  }
  const pieces = [
    "'",
    "''",
    '\\',
    'e',
    'E',
    'name',
    'U&',
    'B',
    ' ',
    '\n',
    '"',
    '$',
    '$a$',
    '$$',
    '$b$',
    '--',
    '/*',
    '*/',
    ';',
    'x',
    '1',
    '(',
    ')',
    'LIKE',
  ];

  it('keeps the length, and no input hides a top-level COMMIT from the lint', () => {
    const next = random(12345);
    for (let run = 0; run < 3000; run++) {
      const length = Math.floor(next() * 14);
      let prefix = '';
      for (let i = 0; i < length; i++) prefix += pieces[Math.floor(next() * pieces.length)];
      const sql = `${prefix}\n;COMMIT;`;
      const scanned = scanSql(sql);
      expect(scanned.blank).toHaveLength(sql.length);
      expect(scanned.names).toHaveLength(sql.length);
      // Either the scanner sees the COMMIT in code, or it says it is not sure. Never silence.
      const seen = scanned.complete && /;\s*commit\s*;/i.test(scanned.blank);
      const unsure = !scanned.complete;
      expect(seen || unsure, JSON.stringify(sql)).toBe(true);
      expect(lintMigration(sql), JSON.stringify(sql)).toBeDefined();
    }
  });
});
