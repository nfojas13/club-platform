import { describe, expect, it } from 'vitest';
import { lintMigration } from './lint.js';

describe('lint: third round (F5), a review aid, not a barrier', () => {
  it.each([
    'CREATE FUNCTION evil() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT 1 $$',
    'CREATE OR REPLACE FUNCTION public.evil() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT 1 $$',
    'ALTER FUNCTION anything() OWNER TO someone',
    'ALTER ROUTINE anything() SECURITY DEFINER',
    'CREATE TRIGGER sneaky BEFORE INSERT ON operators FOR EACH ROW EXECUTE FUNCTION f()',
    'CREATE TRIGGER sneaky AFTER UPDATE ON public.operator_sessions FOR EACH ROW EXECUTE FUNCTION f()',
    'CREATE TRIGGER sneaky BEFORE UPDATE ON settings FOR EACH ROW EXECUTE FUNCTION f()',
    'CREATE CONSTRAINT TRIGGER sneaky AFTER INSERT ON permission_sets FOR EACH ROW EXECUTE FUNCTION f()',
    'GRANT UPDATE ON operator_sessions TO someone',
    'REVOKE ALL ON public.operator_sessions FROM someone',
    'ALTER TABLE audit_log DISABLE ROW LEVEL SECURITY',
    'DROP FUNCTION purge_login_attempts(interval)',
    'CREATE OR REPLACE FUNCTION purge_idempotency_keys(interval) RETURNS bigint LANGUAGE sql AS $$ SELECT 1 $$',
    'ALTER FUNCTION club_session_operator_lock_guard() SET search_path = public',
    'DROP FUNCTION club_audit_changes_ok_3(jsonb)',
  ])('refuses %s', (sql) => {
    expect(lintMigration(`${sql};`)).toBeDefined();
  });

  it.each([
    'CREATE FUNCTION purge_login_attempts(retention interval) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$ BEGIN RETURN 0; END $$',
    'CREATE TRIGGER operator_sessions_guard BEFORE UPDATE ON operator_sessions FOR EACH ROW EXECUTE FUNCTION club_session_guard()',
    'CREATE TRIGGER mine BEFORE UPDATE ON some_new_table FOR EACH ROW EXECUTE FUNCTION f()',
    'CREATE FUNCTION plain() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
    'ALTER FUNCTION plain() SET search_path = pg_catalog',
    'GRANT SELECT ON some_new_table TO someone',
  ])('accepts %s', (sql) => {
    expect(lintMigration(`${sql};`)).toBeUndefined();
  });
});
