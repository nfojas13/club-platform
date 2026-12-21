-- 0001 baseline: no tables and no changes. It makes the first record in schema_migrations and
-- checks that the database was prepared by `pnpm db:bootstrap-roles`. The tables of the foundation
-- come with 0002 (P1-08).
--
-- No extensions are needed: keys are UUIDv7 made by the server (03 section 1), money is bigint, and
-- PostgreSQL 18 has what the foundation uses. Roles and their default privileges are not set here
-- because they depend on the role names of each environment; the role set-up does that.
--
-- Encoding and collation: UTF8 and the cluster default (en_US.utf8 in the local image). Nothing may
-- depend on the sort order of text: unique keys use exact values, case-insensitive uniqueness uses
-- a unique index on lower(column) (no citext), and an order that must be stable on every server
-- says COLLATE "C" explicitly. See apps/server/README.md.
DO $$
BEGIN
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'migrations must not run as a superuser';
  END IF;
  IF current_setting('server_encoding') <> 'UTF8' THEN
    RAISE EXCEPTION 'the database encoding must be UTF8';
  END IF;
  IF NOT has_schema_privilege(current_user, 'public', 'CREATE') THEN
    RAISE EXCEPTION 'the migration role cannot create objects in schema public; run the role set-up';
  END IF;
END
$$;
