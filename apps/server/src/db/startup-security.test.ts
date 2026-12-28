import { describe, expect, it } from 'vitest';
import { DatabaseStartupError } from './errors.js';
import { SECURITY_CHECKS, SECURITY_FUNCTIONS, SECURITY_TRIGGERS } from './guards.js';
import { parseMigrationFiles } from './migrations/files.js';
import { assertReadyForService } from './startup-check.js';
import type { Queryable } from './sql-format.js';

const safeRole = {
  powerful: false,
  can_create: false,
  database_rights: false,
  owns_objects: false,
  has_memberships: false,
  has_settings: false,
};
const appendOnlyOk = {
  table_name: 'audit_log',
  rows_guarded: true,
  truncate_guarded: true,
  trigger_count: 2,
  function_ok: true,
  plain_table: true,
  can_change: false,
};
const files = parseMigrationFiles([
  { filename: '0001_a.sql', sql: 'one' },
  { filename: '0002_foundation.sql', sql: 'two' },
  { filename: '0003_foundation_hardening.sql', sql: 'three' },
  { filename: '0004_foundation_hardening_2.sql', sql: 'four' },
  { filename: '0005_foundation_hardening_3.sql', sql: 'five' },
]);
const applied = files.map((f) => ({ version: f.version, name: f.name, checksum: f.checksum }));
// The files here end at 0005, so entries added by a later migration are not expected.
const early = (entry: { migration?: unknown }) => entry.migration === undefined;
const expectedCount =
  SECURITY_TRIGGERS.filter(early).length +
  SECURITY_FUNCTIONS.length +
  SECURITY_CHECKS.filter(early).length;

function db(securityRows: Record<string, unknown>[]): Queryable {
  return {
    query: (text: string) => {
      if (text.includes('pg_shdepend')) return Promise.resolve({ rows: [safeRole] });
      if (text.includes('club_append_only_guard')) return Promise.resolve({ rows: [appendOnlyOk] });
      if (text.includes('has_table_privilege')) {
        return Promise.resolve({ rows: [{ can_change: false, owns_it: false }] });
      }
      if (text.includes('pg_trigger')) return Promise.resolve({ rows: securityRows });
      return Promise.resolve({ rows: applied });
    },
  };
}

const allOk = Array.from({ length: expectedCount }, (_, i) => ({
  kind: 'x',
  item: `${i}`,
  ok: true,
}));

async function code(rows: Record<string, unknown>[]): Promise<string | undefined> {
  try {
    await assertReadyForService(db(rows), files);
    return undefined;
  } catch (err) {
    expect(err).toBeInstanceOf(DatabaseStartupError);
    return (err as DatabaseStartupError).code;
  }
}

describe('assertReadyForService: security triggers and functions', () => {
  it('passes when every item is in place', async () => {
    expect(await code(allOk)).toBeUndefined();
  });

  it('refuses when one item is not ok', async () => {
    expect(await code([{ kind: 'trigger', item: 'a', ok: false }, ...allOk.slice(1)])).toBe(
      'security_guards_unprotected',
    );
  });

  it('refuses when an item is missing from the answer', async () => {
    expect(await code(allOk.slice(1))).toBe('security_guards_unprotected');
  });

  it('refuses a null answer', async () => {
    expect(await code([{ kind: 'check', item: 'a', ok: null }, ...allOk.slice(1)])).toBe(
      'security_guards_unprotected',
    );
  });

  it('uses a fixed text that carries no names from the database', async () => {
    try {
      await assertReadyForService(db([{ kind: 'trigger', item: 'secret-name', ok: false }]), files);
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain('secret-name');
    }
  });
});
