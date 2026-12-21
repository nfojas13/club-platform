import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GUARD_FUNCTION_NAMES } from '../guards.js';
import { lintMigration } from './lint.js';

describe('lint: second round of guard rules (a review aid, not a barrier)', () => {
  it.each([
    'ALTER TABLE audit_log ADD COLUMN x int, DISABLE TRIGGER audit_log_append_only_rows',
    'ALTER TABLE audit_log ADD COLUMN x int, DROP COLUMN reason',
    'ALTER TABLE audit_log ADD COLUMN x int, ENABLE ROW LEVEL SECURITY',
    'ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY',
    'ALTER TABLE audit_log DISABLE ROW LEVEL SECURITY',
    'ALTER TABLE audit_log FORCE ROW LEVEL SECURITY',
    'CREATE POLICY p ON audit_log USING (true)',
    'WITH d AS (DELETE FROM audit_log RETURNING *) SELECT * FROM d',
    'WITH u AS (UPDATE audit_log SET reason = NULL RETURNING *) SELECT * FROM u',
    'EXPLAIN ANALYZE DELETE FROM audit_log',
    'EXPLAIN (ANALYZE) UPDATE audit_log SET reason = NULL',
    'INSERT INTO audit_log (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET reason = NULL',
    'GRANT INSERT ON operator_session_retired_tokens TO someone',
    'REVOKE ALL ON operator_session_retired_tokens FROM someone',
    'DROP TRIGGER operator_sessions_guard ON operator_sessions',
    'DROP TRIGGER IF EXISTS operators_auth_guard ON public.operators',
    'ALTER TABLE operators DISABLE TRIGGER operators_auth_guard',
    'ALTER TABLE operator_sessions ENABLE TRIGGER operator_sessions_guard',
    'ALTER TABLE operator_sessions ENABLE REPLICA TRIGGER operator_sessions_guard',
    'ALTER TABLE operator_assignments DISABLE TRIGGER ALL',
    'DROP TRIGGER permission_set_items_guard ON permission_set_items',
  ])('refuses %s', (sql) => {
    expect(lintMigration(`${sql};`)).toBeDefined();
  });

  it.each(GUARD_FUNCTION_NAMES)('refuses to replace, drop or alter %s', (name) => {
    for (const sql of [
      `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`,
      `DROP FUNCTION ${name}()`,
      `DROP FUNCTION IF EXISTS public.${name}`,
      `ALTER FUNCTION ${name}() SECURITY DEFINER`,
    ]) {
      expect(lintMigration(`${sql};`)).toMatch(/guard function/);
    }
  });

  it('lists every club_* guard function of migrations 0002 to 0004', () => {
    const dir = join(__dirname, '..', '..', '..', 'migrations');
    const files = [
      '0002_foundation.sql',
      '0003_foundation_hardening.sql',
      '0004_foundation_hardening_2.sql',
    ];
    const created = new Set<string>();
    for (const file of files) {
      const sql = readFileSync(join(dir, file), 'utf8');
      for (const m of sql.matchAll(/create\s+(?:or\s+replace\s+)?function\s+(club_\w+)\s*\(/gi)) {
        if (m[1] !== undefined) created.add(m[1]);
      }
    }
    const helpers = new Set([
      'club_app_privileges',
      'club_app_lock_function',
      'club_app_allow_function',
    ]);
    for (const name of created) {
      if (!helpers.has(name)) expect(GUARD_FUNCTION_NAMES, name).toContain(name);
    }
  });

  it.each([
    'ALTER TABLE audit_log ADD COLUMN x int, ADD COLUMN y int',
    'ALTER TABLE audit_log ADD CONSTRAINT c CHECK (a IN (1, 2, 3))',
    'ALTER TABLE operators ENABLE ALWAYS TRIGGER operators_auth_guard',
    'CREATE TABLE x (id uuid PRIMARY KEY, log_id uuid REFERENCES audit_log (id))',
    'CREATE TABLE y (log_id uuid NOT NULL REFERENCES public.audit_log)',
    'ALTER TABLE x ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES audit_log (id)',
    'INSERT INTO audit_log (id) VALUES (1)',
    'SELECT * FROM audit_log',
    'WITH s AS (SELECT * FROM audit_log) SELECT count(*) FROM s',
    'CREATE FUNCTION club_new_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$',
    'CREATE TRIGGER operators_auth_guard BEFORE INSERT ON operators FOR EACH ROW EXECUTE FUNCTION club_new_guard()',
    'CREATE TRIGGER t BEFORE INSERT ON other_table FOR EACH ROW EXECUTE FUNCTION club_new_guard()',
  ])('accepts %s', (sql) => {
    expect(lintMigration(`${sql};`)).toBeUndefined();
  });

  it('allows the DROP of a superseded CHECK, and no other DROP CONSTRAINT', () => {
    expect(
      lintMigration('ALTER TABLE audit_log DROP CONSTRAINT audit_log_changes_keys_check;'),
    ).toBeUndefined();
    expect(
      lintMigration('ALTER TABLE audit_log DROP CONSTRAINT audit_log_action_check;'),
    ).toBeDefined();
    expect(
      lintMigration(
        'ALTER TABLE audit_log DROP CONSTRAINT audit_log_changes_keys_check, DROP COLUMN reason;',
      ),
    ).toBeDefined();
  });

  it('refuses a foreign key mention only when the table is the target', () => {
    expect(lintMigration('ALTER TABLE audit_log DROP CONSTRAINT c;')).toBeDefined();
    expect(lintMigration('UPDATE x SET a = 1;')).toBeUndefined();
  });
});
