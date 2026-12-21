-- 0002 foundation (P1-08): the tables of 03 section 3, the helpers that every later migration
-- uses to give rights to the application role, and the append-only guard of the [F] tables.
-- Decisions: docs/adr/0018-foundation-schema-decisions.md. Design: docs/architecture/03-database-schema.md.
--
-- Conventions (03 section 1)
--   * Keys are UUIDv7 made by the server; no column has a default for them. (PostgreSQL 18 has
--     uuidv7(), used below only for the one row this file seeds.)
--   * Enums are text + CHECK. NOT NULL unless the column says it can be empty. Time is timestamptz.
--   * Editable [C] rows carry `version`; the server updates with `WHERE version = $n`.
--   * Every constraint and index has an explicit name, because the schema check
--     (apps/server/src/db/schema) compares the database with the Drizzle definitions by name.
--   * Text that people see is checked for control and bidirectional-control characters
--     (the contract's DisplayName pattern), as a second line behind the API validation.
--   * Case-insensitive uniqueness is a unique index on lower(column): no citext (see README).
--
-- Rights: the role set-up gives the application role SELECT and INSERT on new tables by default. This
-- file states the exact rights of every table with club_app_privileges(), which first takes
-- everything away. Nobody gets TRUNCATE, TRIGGER or REFERENCES.

-- ---------------------------------------------------------------------------------------------
-- 1. Helpers for this and later migrations
-- ---------------------------------------------------------------------------------------------

-- The runner puts the name of the application role in the transaction setting club.app_role
-- (a file cannot name it: it differs per environment).
-- Sets the exact rights of that role on a table: everything is revoked, then the listed rights
-- are granted. Only SELECT, INSERT, UPDATE and DELETE can be listed.
CREATE FUNCTION club_app_privileges(target regclass, privileges text) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  app_role text := nullif(current_setting('club.app_role', true), '');
  wanted text[] := string_to_array(regexp_replace(privileges, '\s', '', 'g'), ',');
  one text;
BEGIN
  IF app_role IS NULL THEN
    RAISE EXCEPTION 'the application role is not known: run migrations with the migration runner (pnpm db:migrate)';
  END IF;
  FOREACH one IN ARRAY wanted LOOP
    IF one NOT IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE') THEN
      RAISE EXCEPTION 'club_app_privileges grants only SELECT, INSERT, UPDATE and DELETE, not %', one;
    END IF;
  END LOOP;
  EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', target, app_role);
  EXECUTE format('GRANT %s ON TABLE %s TO %I', array_to_string(wanted, ', '), target, app_role);
END
$$;

-- Takes EXECUTE on a function away from PUBLIC and from the application role. The default
-- privileges give the application role EXECUTE on every function the migration role creates; a
-- trigger function or a DDL helper must not be callable by it. (A trigger fires without the
-- EXECUTE right of the role that changes the row.) A function that the application is meant to
-- call is simply not passed here.
CREATE FUNCTION club_app_lock_function(target regprocedure) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  app_role text := nullif(current_setting('club.app_role', true), '');
BEGIN
  IF app_role IS NULL THEN
    RAISE EXCEPTION 'the application role is not known: run migrations with the migration runner (pnpm db:migrate)';
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', target);
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', target, app_role);
END
$$;

-- The guard of the [F] tables (03 section 1, ADR 0003). One function serves the row trigger
-- (UPDATE, DELETE) and the statement trigger (TRUNCATE). It names the table and the operation and
-- never a value of the row.
CREATE FUNCTION club_append_only_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only: % is refused', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'CG001', HINT = 'Add a correcting record instead of changing a posted one.';
  RETURN NULL;
END
$$;

-- Makes an [F] table append-only. Use it in the migration that creates the table:
--
--   CREATE TABLE ledger (...);
--   SELECT club_append_only('public.ledger');
--   SELECT club_app_privileges('public.ledger', 'SELECT, INSERT');
--
-- 1. A row trigger refuses UPDATE and DELETE, and a statement trigger refuses TRUNCATE. Both are
--    ENABLE ALWAYS, so they also fire when session_replication_role is replica, and they stop the
--    table owner (the migration role) as well. Only DROP TRIGGER or ALTER TABLE ... DISABLE
--    TRIGGER, which only the owner can do, turns them off; the server's start-up check
--    (src/db/startup-check.ts) refuses to run when that happened to a registered table.
-- 2. Every other role loses UPDATE, DELETE, TRUNCATE, TRIGGER and REFERENCES on the table,
--    including column-level rights (revoking on the table removes them too). SELECT and INSERT
--    are left as they are; set them with club_app_privileges().
-- Table names must be no longer than 40 characters, so that the trigger names stay unique.
CREATE FUNCTION club_append_only(target regclass) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  rel pg_class;
  rows_trigger text;
  truncate_trigger text;
  who oid;
BEGIN
  SELECT * INTO rel FROM pg_class WHERE oid = target;
  IF rel.relkind <> 'r' OR rel.relowner <> (SELECT oid FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'club_append_only needs an ordinary table owned by the migration role';
  END IF;
  IF length(rel.relname) > 40 THEN
    RAISE EXCEPTION 'club_append_only needs a table name of at most 40 characters';
  END IF;
  rows_trigger := rel.relname || '_append_only_rows';
  truncate_trigger := rel.relname || '_append_only_truncate';
  EXECUTE format(
    'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION public.club_append_only_guard()',
    rows_trigger, target);
  EXECUTE format(
    'CREATE TRIGGER %I BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION public.club_append_only_guard()',
    truncate_trigger, target);
  EXECUTE format('ALTER TABLE %s ENABLE ALWAYS TRIGGER %I', target, rows_trigger);
  EXECUTE format('ALTER TABLE %s ENABLE ALWAYS TRIGGER %I', target, truncate_trigger);
  FOR who IN
    SELECT DISTINCT a.grantee
    FROM aclexplode(coalesce(rel.relacl, acldefault('r', rel.relowner))) AS a
    WHERE a.grantee <> rel.relowner
  LOOP
    IF who = 0 THEN
      EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON TABLE %s FROM PUBLIC', target);
    ELSE
      EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON TABLE %s FROM %I',
        target, pg_get_userbyid(who));
    END IF;
  END LOOP;
  -- Column-level rights of a role that holds nothing on the table itself.
  FOR who IN
    SELECT DISTINCT a.grantee
    FROM pg_attribute att, aclexplode(att.attacl) AS a
    WHERE att.attrelid = target AND att.attacl IS NOT NULL AND a.grantee <> rel.relowner
  LOOP
    IF who = 0 THEN
      EXECUTE format('REVOKE UPDATE, REFERENCES ON TABLE %s FROM PUBLIC', target);
    ELSE
      EXECUTE format('REVOKE UPDATE, REFERENCES ON TABLE %s FROM %I', target, pg_get_userbyid(who));
    END IF;
  END LOOP;
END
$$;

-- Refuses to change the named columns of a row. Trigger arguments are the column names.
CREATE FUNCTION club_immutable_columns_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  col text;
BEGIN
  FOREACH col IN ARRAY TG_ARGV LOOP
    IF NOT (to_jsonb(NEW) ? col) THEN
      RAISE EXCEPTION 'club_immutable_columns_guard: % has no column %', TG_TABLE_NAME, col;
    END IF;
    IF to_jsonb(NEW) -> col IS DISTINCT FROM to_jsonb(OLD) -> col THEN
      RAISE EXCEPTION 'column %.% cannot be changed', TG_TABLE_NAME, col USING ERRCODE = 'CG002';
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;

-- Refuses to change or delete a row that belongs to the system (permission_sets.system_key).
CREATE FUNCTION club_system_row_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'a system row of % cannot be changed or deleted', TG_TABLE_NAME USING ERRCODE = 'CG003';
  RETURN NULL;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. Organization and branches [C]
-- ---------------------------------------------------------------------------------------------

CREATE TABLE organization (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  currency char(3) NOT NULL DEFAULT 'PHP',
  time_zone text NOT NULL DEFAULT 'Asia/Manila',
  default_locale text NOT NULL DEFAULT 'en',
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT organization_name_check CHECK (char_length(name) BETWEEN 1 AND 100
    AND name !~ '[\x01-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]'),
  CONSTRAINT organization_currency_check CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT organization_time_zone_check CHECK (char_length(time_zone) BETWEEN 1 AND 64
    AND time_zone ~ '^[A-Za-z0-9_+/-]+$'),
  CONSTRAINT organization_default_locale_check CHECK (default_locale ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  CONSTRAINT organization_version_check CHECK (version >= 1)
);
-- Exactly one organization per deployment (ADR 0015): every row has the same value of the constant.
CREATE UNIQUE INDEX organization_single_row ON organization ((true));
CREATE TRIGGER organization_immutable BEFORE UPDATE ON organization
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('id', 'currency');

CREATE TABLE branches (
  id uuid PRIMARY KEY,
  code text NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT branches_code_check CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{1,15}$'),
  CONSTRAINT branches_name_check CHECK (char_length(name) BETWEEN 1 AND 100
    AND name !~ '[\x01-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]'),
  CONSTRAINT branches_status_check CHECK (status IN ('active', 'archived')),
  CONSTRAINT branches_version_check CHECK (version >= 1)
);
CREATE UNIQUE INDEX branches_code_lower_key ON branches (lower(code));
CREATE TRIGGER branches_immutable BEFORE UPDATE ON branches
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('id', 'code');

-- ---------------------------------------------------------------------------------------------
-- 3. Operators, permission sets and assignments [C]
-- ---------------------------------------------------------------------------------------------

CREATE TABLE operators (
  id uuid PRIMARY KEY,
  username text NOT NULL,
  display_name text NOT NULL,
  -- Argon2id in PHC format ($argon2id$v=19$m=...$...), so the parameters travel with the hash.
  password_hash text NOT NULL,
  pin_hash text,
  status text NOT NULL DEFAULT 'active',
  must_change_password boolean NOT NULL DEFAULT true,
  -- Expiry of a temporary password (ADR 0017); only while must_change_password.
  must_change_by timestamptz,
  auth_version integer NOT NULL DEFAULT 1,
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT operators_username_check CHECK (username ~ '^[A-Za-z0-9._-]{3,64}$'),
  CONSTRAINT operators_display_name_check CHECK (char_length(display_name) BETWEEN 1 AND 100
    AND display_name !~ '[\x01-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]'),
  CONSTRAINT operators_password_hash_check CHECK (starts_with(password_hash, '$argon2id$')),
  CONSTRAINT operators_pin_hash_check CHECK (pin_hash IS NULL OR starts_with(pin_hash, '$argon2id$')),
  CONSTRAINT operators_status_check CHECK (status IN ('active', 'disabled')),
  CONSTRAINT operators_must_change_by_check CHECK (must_change_by IS NULL OR must_change_password),
  CONSTRAINT operators_auth_version_check CHECK (auth_version >= 1),
  CONSTRAINT operators_version_check CHECK (version >= 1)
);
CREATE UNIQUE INDEX operators_username_lower_key ON operators (lower(username));
CREATE TRIGGER operators_immutable BEFORE UPDATE ON operators
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('id');

CREATE TABLE permission_sets (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  -- A preset the system depends on, for example owner. Such a row cannot be changed or deleted.
  system_key text,
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT permission_sets_name_check CHECK (char_length(name) BETWEEN 1 AND 100
    AND name !~ '[\x01-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]'),
  CONSTRAINT permission_sets_system_key_check CHECK (system_key IS NULL OR system_key ~ '^[a-z][a-z_]*$'),
  CONSTRAINT permission_sets_version_check CHECK (version >= 1),
  CONSTRAINT permission_sets_system_key_key UNIQUE (system_key)
);
CREATE UNIQUE INDEX permission_sets_name_lower_key ON permission_sets (lower(name));
CREATE TRIGGER permission_sets_immutable BEFORE UPDATE ON permission_sets
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('id', 'system_key');
CREATE TRIGGER permission_sets_system_rows BEFORE UPDATE OR DELETE ON permission_sets
  FOR EACH ROW WHEN (OLD.system_key IS NOT NULL) EXECUTE FUNCTION club_system_row_guard();

-- The Owner set has no items: its permissions are every key of the catalogue, computed when
-- they are needed, so a key added by a later phase reaches owners without a migration.
INSERT INTO permission_sets (id, name, system_key, version) VALUES (uuidv7(), 'Owner', 'owner', 1);

CREATE TABLE permission_set_items (
  permission_set_id uuid NOT NULL REFERENCES permission_sets (id) ON DELETE CASCADE,
  permission_key text NOT NULL,
  CONSTRAINT permission_set_items_pkey PRIMARY KEY (permission_set_id, permission_key),
  CONSTRAINT permission_set_items_key_check CHECK (permission_key ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$')
);

CREATE TABLE operator_assignments (
  id uuid PRIMARY KEY,
  operator_id uuid NOT NULL REFERENCES operators (id),
  -- A set in use cannot be deleted (permission_set_in_use).
  permission_set_id uuid NOT NULL REFERENCES permission_sets (id),
  -- NULL means all branches.
  branch_id uuid REFERENCES branches (id),
  -- NULLS NOT DISTINCT: two "all branches" assignments of one set are one too many.
  CONSTRAINT operator_assignments_unique UNIQUE NULLS NOT DISTINCT (operator_id, permission_set_id, branch_id)
);
CREATE INDEX operator_assignments_set_idx ON operator_assignments (permission_set_id);
CREATE INDEX operator_assignments_branch_idx ON operator_assignments (branch_id) WHERE branch_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------
-- 4. Sessions and login attempts [W]
-- ---------------------------------------------------------------------------------------------

-- One row per refresh-token FAMILY (ADR 0018): id is the JWT sid and never changes. A rotation
-- updates refresh_token_hash in place and moves the old hash to operator_session_retired_tokens,
-- where reuse is detected.
CREATE TABLE operator_sessions (
  id uuid PRIMARY KEY,
  operator_id uuid NOT NULL REFERENCES operators (id),
  app text NOT NULL,
  device_label text,
  -- SHA-256 of a 256-bit random token, hex.
  refresh_token_hash text NOT NULL,
  created_at timestamptz NOT NULL,
  last_used_at timestamptz NOT NULL,
  -- min(last_used_at + 7 days, absolute_expires_at); the server moves it on every rotation.
  expires_at timestamptz NOT NULL,
  -- created_at + 30 days. Never changes.
  absolute_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text,
  -- Wrong current passwords at POST /auth/change-password; the session is revoked after N.
  password_change_failures integer NOT NULL DEFAULT 0,
  CONSTRAINT operator_sessions_app_check CHECK (app IN ('manager_web', 'manager_mobile')),
  CONSTRAINT operator_sessions_device_label_check CHECK (device_label IS NULL OR (
    char_length(device_label) BETWEEN 1 AND 100
    AND device_label !~ '[\x01-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]')),
  CONSTRAINT operator_sessions_token_hash_check CHECK (refresh_token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT operator_sessions_times_check CHECK (
    last_used_at >= created_at AND absolute_expires_at > created_at AND expires_at <= absolute_expires_at),
  CONSTRAINT operator_sessions_revoked_check CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
  CONSTRAINT operator_sessions_revoked_reason_check CHECK (revoked_reason IS NULL OR revoked_reason ~ '^[a-z][a-z_]*$'),
  CONSTRAINT operator_sessions_failures_check CHECK (password_change_failures >= 0),
  CONSTRAINT operator_sessions_token_hash_key UNIQUE (refresh_token_hash)
);
CREATE INDEX operator_sessions_operator_active_idx ON operator_sessions (operator_id) WHERE revoked_at IS NULL;
CREATE TRIGGER operator_sessions_immutable BEFORE UPDATE ON operator_sessions
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard(
    'id', 'operator_id', 'app', 'created_at', 'absolute_expires_at');

-- Every refresh token that was replaced by a rotation. Presenting one of them means the token was
-- copied: the family is revoked. Rows are only added (a later migration designs the retention).
CREATE TABLE operator_session_retired_tokens (
  token_hash text PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES operator_sessions (id) ON DELETE CASCADE,
  retired_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT operator_session_retired_tokens_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$')
);
CREATE INDEX operator_session_retired_tokens_session_idx ON operator_session_retired_tokens (session_id);

CREATE TABLE login_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- login: sign-in. password_change: a wrong current password (identifier = the operator id).
  kind text NOT NULL DEFAULT 'login',
  -- Keyed HMAC-SHA-256 (hex) of the normalized username or operator id, never the name itself.
  identifier_hash text NOT NULL,
  ip inet NOT NULL,
  succeeded boolean NOT NULL,
  attempted_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT login_attempts_kind_check CHECK (kind IN ('login', 'password_change')),
  CONSTRAINT login_attempts_identifier_check CHECK (identifier_hash ~ '^[0-9a-f]{64}$')
);
CREATE INDEX login_attempts_identifier_idx ON login_attempts (identifier_hash, attempted_at);
CREATE INDEX login_attempts_ip_idx ON login_attempts (ip, attempted_at);

-- ---------------------------------------------------------------------------------------------
-- 5. Audit log [F]
-- ---------------------------------------------------------------------------------------------

CREATE TABLE audit_log (
  id uuid PRIMARY KEY,
  actor_type text NOT NULL,
  -- No foreign key: the actor can be an operator, a customer or the system.
  actor_id uuid,
  action text NOT NULL,
  entity_type text NOT NULL,
  -- No foreign key: any table can be the entity.
  entity_id uuid NOT NULL,
  branch_id uuid REFERENCES branches (id),
  app text NOT NULL,
  -- Devices exist from Phase 2, which adds the foreign key.
  device_id uuid,
  -- Old and new values of fields from a per-action allow-list; never a secret (ADR 0017).
  changes jsonb NOT NULL DEFAULT '{}',
  reason text,
  occurred_at timestamptz NOT NULL,
  CONSTRAINT audit_log_actor_type_check CHECK (actor_type IN ('operator', 'customer', 'system')),
  CONSTRAINT audit_log_action_check CHECK (action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$'),
  CONSTRAINT audit_log_entity_type_check CHECK (entity_type ~ '^[a-z][a-z0-9_]*$'),
  CONSTRAINT audit_log_app_check CHECK (app IN ('manager_web', 'manager_mobile', 'client', 'companion', 'server')),
  CONSTRAINT audit_log_changes_check CHECK (jsonb_typeof(changes) = 'object'),
  CONSTRAINT audit_log_reason_check CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 500)
);
CREATE INDEX audit_log_entity_idx ON audit_log (entity_type, entity_id, occurred_at);
CREATE INDEX audit_log_actor_idx ON audit_log (actor_id, occurred_at);
CREATE INDEX audit_log_branch_idx ON audit_log (branch_id, occurred_at);
-- GET /audit-log without a filter lists the newest first.
CREATE INDEX audit_log_recent_idx ON audit_log (occurred_at DESC, id DESC);

-- ---------------------------------------------------------------------------------------------
-- 6. Idempotency keys, outbox and settings
-- ---------------------------------------------------------------------------------------------

-- Written in the transaction of the operation, so a failed operation leaves no row. A stored
-- response never changes, so the application role cannot UPDATE; a purge after 24 hours DELETEs.
CREATE TABLE idempotency_keys (
  -- Caller, method and the concrete path, for example operator:<id>:POST:/api/v1/operators.
  scope text NOT NULL,
  key text NOT NULL,
  -- HMAC-SHA-256 (hex) of the canonical request, never the request body.
  request_hash text NOT NULL,
  response_status integer NOT NULL,
  response_body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT idempotency_keys_pkey PRIMARY KEY (scope, key),
  CONSTRAINT idempotency_keys_scope_check CHECK (char_length(scope) BETWEEN 1 AND 512),
  CONSTRAINT idempotency_keys_key_check CHECK (char_length(key) BETWEEN 1 AND 128),
  CONSTRAINT idempotency_keys_hash_check CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT idempotency_keys_status_check CHECK (response_status BETWEEN 100 AND 599)
);
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);

CREATE TABLE outbox_events (
  id uuid PRIMARY KEY,
  type text NOT NULL,
  schema_version integer NOT NULL DEFAULT 1,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL,
  CONSTRAINT outbox_events_type_check CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$'),
  CONSTRAINT outbox_events_schema_version_check CHECK (schema_version >= 1),
  CONSTRAINT outbox_events_aggregate_type_check CHECK (aggregate_type ~ '^[a-z][a-z0-9_]*$'),
  CONSTRAINT outbox_events_payload_check CHECK (jsonb_typeof(payload) = 'object')
);

CREATE TABLE outbox_deliveries (
  event_id uuid NOT NULL REFERENCES outbox_events (id),
  consumer text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outbox_deliveries_pkey PRIMARY KEY (event_id, consumer),
  CONSTRAINT outbox_deliveries_consumer_check CHECK (consumer ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  CONSTRAINT outbox_deliveries_status_check CHECK (status IN ('pending', 'delivered', 'failed')),
  CONSTRAINT outbox_deliveries_attempts_check CHECK (attempts >= 0)
);
CREATE INDEX outbox_deliveries_due_idx ON outbox_deliveries (consumer, next_attempt_at) WHERE status = 'pending';
CREATE TRIGGER outbox_deliveries_immutable BEFORE UPDATE ON outbox_deliveries
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('event_id', 'consumer');

CREATE TABLE settings (
  id uuid PRIMARY KEY,
  -- NULL means the organization.
  branch_id uuid REFERENCES branches (id),
  key text NOT NULL,
  -- A plain setting has value; a secret has encrypted_value (the envelope is the encryption task's).
  value jsonb,
  encrypted_value bytea,
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT settings_key_check CHECK (key ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$' AND char_length(key) <= 128),
  CONSTRAINT settings_one_value_check CHECK ((value IS NULL) <> (encrypted_value IS NULL)),
  CONSTRAINT settings_version_check CHECK (version >= 1),
  CONSTRAINT settings_scope_key_key UNIQUE NULLS NOT DISTINCT (branch_id, key)
);
CREATE TRIGGER settings_immutable BEFORE UPDATE ON settings
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('id', 'branch_id', 'key');

-- ---------------------------------------------------------------------------------------------
-- 7. Rights of the application role, table by table (nothing else may be assumed)
-- ---------------------------------------------------------------------------------------------

-- [C] configuration
SELECT club_app_privileges('public.organization', 'SELECT, INSERT, UPDATE');
SELECT club_app_privileges('public.branches', 'SELECT, INSERT, UPDATE');
SELECT club_app_privileges('public.operators', 'SELECT, INSERT, UPDATE');
SELECT club_app_privileges('public.permission_sets', 'SELECT, INSERT, UPDATE, DELETE');
SELECT club_app_privileges('public.permission_set_items', 'SELECT, INSERT, DELETE');
SELECT club_app_privileges('public.operator_assignments', 'SELECT, INSERT, DELETE');
SELECT club_app_privileges('public.settings', 'SELECT, INSERT, UPDATE, DELETE');
-- [W] workflow
SELECT club_app_privileges('public.operator_sessions', 'SELECT, INSERT, UPDATE');
SELECT club_app_privileges('public.outbox_deliveries', 'SELECT, INSERT, UPDATE');
-- Retention by purge: 90 days (ADR 0017) and 24 hours (contract).
SELECT club_app_privileges('public.login_attempts', 'SELECT, INSERT, DELETE');
SELECT club_app_privileges('public.idempotency_keys', 'SELECT, INSERT, DELETE');
-- Add-only without a trigger: a replaced token and an outbox event never change.
SELECT club_app_privileges('public.operator_session_retired_tokens', 'SELECT, INSERT');
SELECT club_app_privileges('public.outbox_events', 'SELECT, INSERT');
-- [F] fact
SELECT club_append_only('public.audit_log');
SELECT club_app_privileges('public.audit_log', 'SELECT, INSERT');

-- ---------------------------------------------------------------------------------------------
-- 8. The helpers and trigger functions are not callable by the application role
-- ---------------------------------------------------------------------------------------------

SELECT club_app_lock_function('club_append_only_guard()'::regprocedure);
SELECT club_app_lock_function('club_immutable_columns_guard()'::regprocedure);
SELECT club_app_lock_function('club_system_row_guard()'::regprocedure);
SELECT club_app_lock_function('club_append_only(regclass)'::regprocedure);
SELECT club_app_lock_function('club_app_privileges(regclass, text)'::regprocedure);
SELECT club_app_lock_function('club_app_lock_function(regprocedure)'::regprocedure);
