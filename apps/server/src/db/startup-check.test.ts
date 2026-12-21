import { describe, expect, it } from 'vitest';
import { DatabaseStartupError } from './errors.js';
import { parseMigrationFiles } from './migrations/files.js';
import { assertReadyForService } from './startup-check.js';
import type { Queryable } from './sql-format.js';

const files = parseMigrationFiles([{ filename: '0001_a.sql', sql: 'one' }]);
const safeRole = {
  powerful: false,
  can_create: false,
  database_rights: false,
  owns_objects: false,
  has_memberships: false,
  has_settings: false,
};
const safeMigrationsRights = { can_change: false, owns_it: false };

function fakeDb(
  role: Record<string, unknown>,
  migrations: unknown,
  rights: Record<string, unknown> = safeMigrationsRights,
): Queryable {
  return {
    query: (text: string) => {
      if (text.includes('pg_shdepend')) return Promise.resolve({ rows: [role] });
      if (text.includes('has_table_privilege')) return Promise.resolve({ rows: [rights] });
      if (migrations instanceof Error) return Promise.reject(migrations);
      return Promise.resolve({ rows: migrations as Record<string, unknown>[] });
    },
  };
}

async function codeOf(db: Queryable): Promise<string | undefined> {
  try {
    await assertReadyForService(db, files);
    return undefined;
  } catch (err) {
    expect(err).toBeInstanceOf(DatabaseStartupError);
    return (err as DatabaseStartupError).code;
  }
}

const applied = [{ version: 1, name: 'a', checksum: files[0]?.checksum }];

describe('assertReadyForService', () => {
  it('passes when the role is safe and every file is applied', async () => {
    expect(await codeOf(fakeDb(safeRole, applied))).toBeUndefined();
  });

  it.each([
    { ...safeRole, powerful: true },
    { ...safeRole, can_create: true },
    { ...safeRole, database_rights: true },
    { ...safeRole, owns_objects: true },
    { ...safeRole, has_memberships: true },
    { ...safeRole, has_settings: true },
    {},
  ])('refuses a role that may change the schema or has more rights: %j', async (role) => {
    expect(await codeOf(fakeDb(role, applied))).toBe('role_unsafe');
  });

  it.each([{ can_change: true, owns_it: false }, { can_change: false, owns_it: true }, {}])(
    'refuses a role with rights on the migrations table: %j',
    async (rights) => {
      expect(await codeOf(fakeDb(safeRole, applied, rights))).toBe('role_unsafe');
    },
  );

  it('refuses a missing migrations table', async () => {
    const missing = Object.assign(new Error('relation does not exist'), { code: '42P01' });
    expect(await codeOf(fakeDb(safeRole, missing))).toBe('migrations_table_missing');
  });

  it('refuses unapplied files', async () => {
    expect(await codeOf(fakeDb(safeRole, []))).toBe('migrations_unapplied');
  });

  it('refuses an edited applied file', async () => {
    const row = [{ version: 1, name: 'a', checksum: 'f'.repeat(64) }];
    expect(await codeOf(fakeDb(safeRole, row))).toBe('migrations_checksum_mismatch');
  });

  it('refuses a database that is ahead of the files', async () => {
    const rows = [...applied, { version: 2, name: 'b', checksum: 'a'.repeat(64) }];
    expect(await codeOf(fakeDb(safeRole, rows))).toBe('migrations_database_ahead');
  });

  it('reports a connection failure as fixed text that holds nothing from the error', async () => {
    const lost = new Error('connect ECONNREFUSED postgres://u:p4ssw0rd@h/db');
    const error = await assertReadyForService(fakeDb(safeRole, lost), files).catch(
      (err: unknown) => err,
    );
    expect(error).toMatchObject({ code: 'unreachable' });
    expect((error as Error).message).not.toContain('p4ssw0rd');
  });
});

describe('assertReadyForService: append-only tables', () => {
  const foundation = parseMigrationFiles([
    { filename: '0001_a.sql', sql: 'one' },
    { filename: '0002_foundation.sql', sql: 'two' },
  ]);
  const appliedBoth = foundation.map((f) => ({
    version: f.version,
    name: f.name,
    checksum: f.checksum,
  }));
  const protectedRow = {
    table_name: 'audit_log',
    rows_guarded: true,
    truncate_guarded: true,
    trigger_count: 2,
    function_ok: true,
    plain_table: true,
    can_change: false,
  };

  function db(guardRows: Record<string, unknown>[]): Queryable {
    return {
      query: (text: string) => {
        if (text.includes('pg_shdepend')) return Promise.resolve({ rows: [safeRole] });
        if (text.includes('club_append_only_guard')) return Promise.resolve({ rows: guardRows });
        if (text.includes('has_table_privilege')) {
          return Promise.resolve({ rows: [safeMigrationsRights] });
        }
        return Promise.resolve({ rows: appliedBoth });
      },
    };
  }

  async function code(guardRows: Record<string, unknown>[]): Promise<string | undefined> {
    try {
      await assertReadyForService(db(guardRows), foundation);
      return undefined;
    } catch (err) {
      expect(err).toBeInstanceOf(DatabaseStartupError);
      return (err as DatabaseStartupError).code;
    }
  }

  it('passes when audit_log has both triggers and the role cannot change it', async () => {
    expect(await code([protectedRow])).toBeUndefined();
  });

  it.each([
    [{ ...protectedRow, rows_guarded: false }],
    [{ ...protectedRow, truncate_guarded: false }],
    [{ ...protectedRow, can_change: true }],
    [{ ...protectedRow, trigger_count: 3 }],
    [{ ...protectedRow, function_ok: false }],
    [{ ...protectedRow, plain_table: false }],
    [{ table_name: 'something_else' }],
  ])('refuses to start when audit_log is not protected: %j', async (row) => {
    expect(await code([row])).toBe('append_only_unprotected');
  });

  it('refuses to start when the table is missing from the answer', async () => {
    expect(await code([])).toBe('append_only_unprotected');
  });

  it('keeps the message fixed and free of names and values', async () => {
    try {
      await assertReadyForService(db([]), foundation);
    } catch (err) {
      expect((err as Error).message).not.toContain('audit_log');
    }
  });
});
