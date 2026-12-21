-- 0003 foundation hardening (P1-08 review: security audit F1-F8, code review).
-- Decisions: docs/adr/0018-foundation-schema-decisions.md. 0002 is applied and checksummed, so every
-- change is here. Nothing in this file touches the rows of audit_log except ALTER TABLE ... ADD CONSTRAINT.
--
--   F1  club_app_privileges refuses UPDATE and DELETE on a table that has the append-only guard.
--   F2  triggers on operator_sessions and operators: a session cannot be weakened by the application
--       role, a rotated token is retired by the database, disabling or a new password ends sessions.
--   F3  permission-set rules that must hold whatever the service does.
--   F5  purge functions instead of DELETE rights on login_attempts and idempotency_keys.
--   F6  CHECKs against secrets in audit changes, plain secret settings and huge stored responses.
--   F7  name hygiene CHECKs.
--   F8  the immutable-column and system-row triggers are ENABLE ALWAYS.

-- ---------------------------------------------------------------------------------------------
-- 1. Helpers
-- ---------------------------------------------------------------------------------------------

-- Same as 0002, plus: a table that has the append-only guard cannot be given UPDATE or DELETE
-- (a later migration that calls club_append_only first and this second stays correct).
CREATE OR REPLACE FUNCTION club_app_privileges(target regclass, privileges text) RETURNS void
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
    IF one IN ('UPDATE', 'DELETE') AND EXISTS (
      SELECT 1 FROM pg_trigger t
      WHERE t.tgrelid = target AND NOT t.tgisinternal
        AND t.tgfoid = to_regproc('public.club_append_only_guard')
    ) THEN
      RAISE EXCEPTION 'table % is append-only: it cannot be given %', target, one USING ERRCODE = 'CG001';
    END IF;
  END LOOP;
  EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', target, app_role);
  EXECUTE format('GRANT %s ON TABLE %s TO %I', array_to_string(wanted, ', '), target, app_role);
END
$$;

-- The counterpart of club_app_lock_function: a function the server is meant to call. PUBLIC loses
-- EXECUTE, the application role gets it.
CREATE FUNCTION club_app_allow_function(target regprocedure) RETURNS void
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
  EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', target, app_role);
END
$$;

-- ---------------------------------------------------------------------------------------------
-- 2. F2: operator_sessions
-- ---------------------------------------------------------------------------------------------

-- What the application role may not do with the UPDATE right it needs for rotation and revocation:
-- un-revoke or change the reason, rotate a revoked session, or move time backwards.
CREATE FUNCTION club_session_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND (
       NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
       OR NEW.revoked_reason IS DISTINCT FROM OLD.revoked_reason
       OR NEW.refresh_token_hash IS DISTINCT FROM OLD.refresh_token_hash) THEN
    RAISE EXCEPTION 'a revoked session stays revoked and keeps its token' USING ERRCODE = 'CG004';
  END IF;
  IF NEW.last_used_at < OLD.last_used_at OR NEW.expires_at < OLD.expires_at THEN
    RAISE EXCEPTION 'the use and expiry times of a session never move backwards' USING ERRCODE = 'CG004';
  END IF;
  RETURN NEW;
END
$$;

-- The database, not the service, files a replaced refresh token in operator_session_retired_tokens,
-- so no rotation can skip it and the application role cannot forge a retired token (it has no
-- INSERT right there). SECURITY DEFINER because of that; the search path is fixed and the function
-- cannot be called directly (a trigger function, EXECUTE revoked below).
CREATE FUNCTION club_session_retire_token() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  INSERT INTO public.operator_session_retired_tokens (token_hash, session_id)
  VALUES (OLD.refresh_token_hash, OLD.id);
  RETURN NULL;
END
$$;

CREATE TRIGGER operator_sessions_guard BEFORE UPDATE ON operator_sessions
  FOR EACH ROW EXECUTE FUNCTION club_session_guard();
CREATE TRIGGER operator_sessions_retire_token AFTER UPDATE ON operator_sessions
  FOR EACH ROW WHEN (OLD.refresh_token_hash IS DISTINCT FROM NEW.refresh_token_hash)
  EXECUTE FUNCTION club_session_retire_token();
ALTER TABLE operator_sessions ENABLE ALWAYS TRIGGER operator_sessions_guard;
ALTER TABLE operator_sessions ENABLE ALWAYS TRIGGER operator_sessions_retire_token;

-- Only the trigger above writes retired tokens.
SELECT club_app_privileges('public.operator_session_retired_tokens', 'SELECT');

-- ---------------------------------------------------------------------------------------------
-- 3. F2: operators
-- ---------------------------------------------------------------------------------------------

-- auth_version never goes down, and goes up by itself when what the access tokens depend on
-- changes (password, PIN, status, forced change), so cached access ends whatever the service did.
CREATE FUNCTION club_operator_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.auth_version < OLD.auth_version THEN
    RAISE EXCEPTION 'auth_version never decreases' USING ERRCODE = 'CG004';
  END IF;
  IF ROW(NEW.password_hash, NEW.pin_hash, NEW.status, NEW.must_change_password)
       IS DISTINCT FROM ROW(OLD.password_hash, OLD.pin_hash, OLD.status, OLD.must_change_password)
     AND NEW.auth_version <= OLD.auth_version THEN
    NEW.auth_version := OLD.auth_version + 1;
  END IF;
  RETURN NEW;
END
$$;

-- A disabled operator, or one whose password changed, keeps no live session. Disabling ends all of
-- them. A password change ends all but the session named in the transaction setting
-- club.keep_session (the session that changed its own password); without it, all (an administrator's
-- reset). The reasons are the ones of the operator_session.revoked event.
CREATE FUNCTION club_operator_revoke_sessions() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  keep uuid := nullif(current_setting('club.keep_session', true), '')::uuid;
  why text;
BEGIN
  IF NEW.status = 'disabled' AND OLD.status <> 'disabled' THEN
    why := 'disabled';
    keep := NULL;
  ELSIF NEW.password_hash IS DISTINCT FROM OLD.password_hash THEN
    why := CASE WHEN keep IS NULL THEN 'password_reset' ELSE 'password_changed' END;
  ELSE
    RETURN NULL;
  END IF;
  UPDATE public.operator_sessions
  SET revoked_at = now(), revoked_reason = why
  WHERE operator_id = NEW.id AND revoked_at IS NULL AND id IS DISTINCT FROM keep;
  RETURN NULL;
END
$$;

CREATE TRIGGER operators_auth_guard BEFORE UPDATE ON operators
  FOR EACH ROW EXECUTE FUNCTION club_operator_guard();
CREATE TRIGGER operators_revoke_sessions AFTER UPDATE ON operators
  FOR EACH ROW
  WHEN (NEW.status IS DISTINCT FROM OLD.status OR NEW.password_hash IS DISTINCT FROM OLD.password_hash)
  EXECUTE FUNCTION club_operator_revoke_sessions();
ALTER TABLE operators ENABLE ALWAYS TRIGGER operators_auth_guard;
ALTER TABLE operators ENABLE ALWAYS TRIGGER operators_revoke_sessions;

-- ---------------------------------------------------------------------------------------------
-- 4. F3: permission sets
-- ---------------------------------------------------------------------------------------------

ALTER TABLE permission_sets
  ADD CONSTRAINT permission_sets_system_key_known_check CHECK (system_key IS NULL OR system_key IN ('owner'));

-- The Owner set is assigned for all branches only (ADR 0017).
CREATE FUNCTION club_assignment_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.branch_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.permission_sets s WHERE s.id = NEW.permission_set_id AND s.system_key = 'owner'
  ) THEN
    RAISE EXCEPTION 'the Owner set can only be assigned for all branches' USING ERRCODE = 'CG005';
  END IF;
  RETURN NEW;
END
$$;

-- A system set has no items: its permissions are computed.
CREATE FUNCTION club_set_item_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.permission_sets s WHERE s.id = NEW.permission_set_id AND s.system_key IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'a system permission set has no items' USING ERRCODE = 'CG005';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER operator_assignments_guard BEFORE INSERT OR UPDATE ON operator_assignments
  FOR EACH ROW EXECUTE FUNCTION club_assignment_guard();
CREATE TRIGGER permission_set_items_guard BEFORE INSERT OR UPDATE ON permission_set_items
  FOR EACH ROW EXECUTE FUNCTION club_set_item_guard();
ALTER TABLE operator_assignments ENABLE ALWAYS TRIGGER operator_assignments_guard;
ALTER TABLE permission_set_items ENABLE ALWAYS TRIGGER permission_set_items_guard;

-- ---------------------------------------------------------------------------------------------
-- 5. F8: the earlier guards fire in every replication mode
-- ---------------------------------------------------------------------------------------------

ALTER TABLE organization ENABLE ALWAYS TRIGGER organization_immutable;
ALTER TABLE branches ENABLE ALWAYS TRIGGER branches_immutable;
ALTER TABLE operators ENABLE ALWAYS TRIGGER operators_immutable;
ALTER TABLE permission_sets ENABLE ALWAYS TRIGGER permission_sets_immutable;
ALTER TABLE permission_sets ENABLE ALWAYS TRIGGER permission_sets_system_rows;
ALTER TABLE operator_sessions ENABLE ALWAYS TRIGGER operator_sessions_immutable;
ALTER TABLE outbox_deliveries ENABLE ALWAYS TRIGGER outbox_deliveries_immutable;
ALTER TABLE settings ENABLE ALWAYS TRIGGER settings_immutable;

-- ---------------------------------------------------------------------------------------------
-- 6. F5: purge functions instead of DELETE rights
-- ---------------------------------------------------------------------------------------------

-- Deletes login attempts older than the retention, never newer than 90 days (ADR 0017), and
-- returns how many. The caller cannot delete anything else: the application role has no DELETE.
CREATE FUNCTION purge_login_attempts(retention interval) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  removed bigint;
BEGIN
  DELETE FROM public.login_attempts
  WHERE attempted_at < now() - greatest(retention, interval '90 days');
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END
$$;

-- Same for idempotency keys, never newer than 24 hours.
CREATE FUNCTION purge_idempotency_keys(retention interval) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  removed bigint;
BEGIN
  DELETE FROM public.idempotency_keys
  WHERE created_at < now() - greatest(retention, interval '24 hours');
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END
$$;

SELECT club_app_privileges('public.login_attempts', 'SELECT, INSERT');
SELECT club_app_privileges('public.idempotency_keys', 'SELECT, INSERT');
SELECT club_app_allow_function('purge_login_attempts(interval)'::regprocedure);
SELECT club_app_allow_function('purge_idempotency_keys(interval)'::regprocedure);

-- ---------------------------------------------------------------------------------------------
-- 7. F6: CHECKs against secrets and oversize data
-- ---------------------------------------------------------------------------------------------

-- True when no top-level key of the audit changes names a secret. A key is lower-cased and
-- stripped of everything but letters first, so passwordHash, password_hash and PasswordHash are
-- the same. Refused: password, passwd, secret, token, hash, apikey, privatekey, signingkey, hmac,
-- and the keys pin, pincode, pinhash. The one flag that names a password and holds none is
-- mustChangePassword (a boolean), which is allowed. Not an object: true (another CHECK refuses it).
CREATE FUNCTION club_audit_changes_ok(changes jsonb) RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN jsonb_typeof(changes) <> 'object' THEN true
    ELSE NOT EXISTS (
      SELECT 1
      FROM jsonb_object_keys(changes) AS k(name),
           LATERAL (SELECT lower(regexp_replace(k.name, '[^A-Za-z]', '', 'g')) AS n) AS norm
      WHERE norm.n <> 'mustchangepassword'
        AND (norm.n ~ '(password|passwd|secret|token|hash|apikey|privatekey|signingkey|hmac)'
             OR norm.n ~ '^pin(code|hash)?$'))
  END
$$;
SELECT club_app_allow_function('club_audit_changes_ok(jsonb)'::regprocedure);

ALTER TABLE audit_log ADD CONSTRAINT audit_log_changes_keys_check CHECK (club_audit_changes_ok(changes));

-- A setting whose key names a secret must be stored encrypted.
ALTER TABLE settings ADD CONSTRAINT settings_secret_key_check CHECK (
  key !~* '(secret|token|password|passwd|api_?key|private_?key|signing_?key|hmac)' OR encrypted_value IS NOT NULL);

-- A stored response is at most 256 kB, so the store cannot be filled by one request.
ALTER TABLE idempotency_keys ADD CONSTRAINT idempotency_keys_body_size_check CHECK (pg_column_size(response_body) < 262144);

-- ---------------------------------------------------------------------------------------------
-- 8. F7: name hygiene (no leading or trailing whitespace, including no-break and other Unicode spaces, no whitespace-only name, no invisible
--    characters: zero-width space, joiner and non-joiner, line and paragraph separators, byte-order
--    mark, Arabic letter mark)
-- ---------------------------------------------------------------------------------------------

ALTER TABLE organization ADD CONSTRAINT organization_name_hygiene_check CHECK (
  name !~ '^[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]|[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]$' AND name !~ '[\u200b-\u200d\u2028\u2029\ufeff\u061c]');
ALTER TABLE branches ADD CONSTRAINT branches_name_hygiene_check CHECK (
  name !~ '^[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]|[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]$' AND name !~ '[\u200b-\u200d\u2028\u2029\ufeff\u061c]');
ALTER TABLE operators ADD CONSTRAINT operators_display_name_hygiene_check CHECK (
  display_name !~ '^[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]|[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]$' AND display_name !~ '[\u200b-\u200d\u2028\u2029\ufeff\u061c]');
ALTER TABLE permission_sets ADD CONSTRAINT permission_sets_name_hygiene_check CHECK (
  name !~ '^[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]|[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]$' AND name !~ '[\u200b-\u200d\u2028\u2029\ufeff\u061c]');
ALTER TABLE operator_sessions ADD CONSTRAINT operator_sessions_device_label_hygiene_check CHECK (
  device_label IS NULL OR (device_label !~ '^[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]|[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]$' AND device_label !~ '[\u200b-\u200d\u2028\u2029\ufeff\u061c]'));

-- ---------------------------------------------------------------------------------------------
-- 9. The new trigger functions are not callable by the application role
-- ---------------------------------------------------------------------------------------------

SELECT club_app_lock_function('club_session_guard()'::regprocedure);
SELECT club_app_lock_function('club_session_retire_token()'::regprocedure);
SELECT club_app_lock_function('club_operator_guard()'::regprocedure);
SELECT club_app_lock_function('club_operator_revoke_sessions()'::regprocedure);
SELECT club_app_lock_function('club_assignment_guard()'::regprocedure);
SELECT club_app_lock_function('club_set_item_guard()'::regprocedure);
SELECT club_app_lock_function('club_app_allow_function(regprocedure)'::regprocedure);
