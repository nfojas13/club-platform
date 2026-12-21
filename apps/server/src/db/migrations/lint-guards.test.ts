import { describe, expect, it } from 'vitest';
import { lintMigration } from './lint.js';

describe('lint: registered append-only tables and guard functions', () => {
  it.each([
    'UPDATE audit_log SET reason = NULL',
    'DELETE FROM public.audit_log',
    'TRUNCATE audit_log',
    'MERGE INTO audit_log USING x ON true WHEN MATCHED THEN DELETE',
    'ALTER TABLE audit_log DISABLE TRIGGER audit_log_append_only_rows',
    'ALTER TABLE audit_log ENABLE TRIGGER audit_log_append_only_rows',
    'ALTER TABLE audit_log ENABLE REPLICA TRIGGER audit_log_append_only_rows',
    'DROP TRIGGER audit_log_append_only_rows ON audit_log',
    'ALTER TABLE audit_log ALTER COLUMN reason TYPE int USING 1',
    'ALTER TABLE audit_log DROP COLUMN reason',
    'ALTER TABLE audit_log RENAME TO other',
    'ALTER TABLE audit_log OWNER TO someone',
    'ALTER TABLE audit_log NO INHERIT parent',
    'DROP TABLE audit_log',
    'CREATE RULE r AS ON DELETE TO audit_log DO INSTEAD NOTHING',
    'CREATE TRIGGER t BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION f()',
    'CREATE TABLE child () INHERITS (audit_log)',
    'CREATE TABLE part PARTITION OF audit_log DEFAULT',
    'GRANT UPDATE ON audit_log TO someone',
    'REVOKE SELECT ON audit_log FROM someone',
    'CREATE OR REPLACE FUNCTION club_append_only_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$',
    'DROP FUNCTION club_append_only(regclass)',
    'ALTER FUNCTION club_append_only_guard() SECURITY DEFINER',
    'DROP FUNCTION club_immutable_columns_guard()',
    'create or replace function club_system_row_guard() returns trigger language plpgsql as $$ begin return null; end $$',
  ])('refuses %s', (sql) => {
    expect(lintMigration(`${sql};`)).toMatch(/append-only/);
  });

  it.each([
    'ALTER TABLE audit_log ADD COLUMN extra int',
    'ALTER TABLE audit_log ADD CONSTRAINT c CHECK (true)',
    'ALTER TABLE ONLY public.audit_log ADD COLUMN extra int',
    'INSERT INTO audit_log (id) SELECT id FROM other',
    'SELECT * FROM audit_log',
    'CREATE INDEX audit_log_x ON audit_log (actor_id)',
    "SELECT club_append_only('public.audit_log')",
    "SELECT club_app_privileges('public.audit_log', 'SELECT, INSERT')",
    'UPDATE audit_log_other SET x = 1',
    'UPDATE items SET x = 1',
    'CREATE OR REPLACE FUNCTION club_app_privileges(target regclass, privileges text) RETURNS void LANGUAGE sql AS $$ SELECT 1 $$',
    'CREATE FUNCTION club_something_new() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
  ])('accepts %s', (sql) => {
    expect(lintMigration(`${sql};`)).toBeUndefined();
  });

  it('is not fooled by a name in a comment or a string', () => {
    expect(lintMigration("-- UPDATE audit_log\nSELECT 'DELETE FROM audit_log';")).toBeUndefined();
  });
});
