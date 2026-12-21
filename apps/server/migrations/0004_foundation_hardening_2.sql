-- 0004 foundation hardening, second round (P1-08 re-reviews: M1-M3, L1-L3). 0002 and 0003 are
-- applied and checksummed. A guard function is never replaced (the lint refuses it): a stricter
-- rule is a NEW function with its own trigger or CHECK next to the old one, so both must pass.
-- Decisions: docs/adr/0018-foundation-schema-decisions.md.
--
--   M1  club_audit_changes_ok_2: nested keys, more secret words, secret-looking values.
--   M2  settings: secret nouns need encrypted_value unless the key is a plain parameter.
--   L1  no new session for a disabled operator.
--   L2  a refresh token that was retired cannot become current again.
--   L3  more invisible characters, and two spaces in a row, are refused in names.
--   L3b the idempotency size cap counts bytes exactly.

-- ---------------------------------------------------------------------------------------------
-- 1. M1: audit changes
-- ---------------------------------------------------------------------------------------------

-- True when no key at any depth of the audit changes names a secret and no string value looks like
-- one. Keys are split into words (camelCase, snake_case, digits dropped, lower case).
--   Refused: a key whose letters contain password, passwd, passphrase, secret, token, hash, apikey,
--   privatekey, signingkey, hmac, credential, authorization, cookie or bearer; or that has the whole
--   word pin, otp, jwt or cvv (so newPin, old_pin and PIN are refused, pinned and spinning are not).
--   Allowed although they contain such a word: the flag mustChangePassword, and any key whose LAST
--   word says it is not the secret itself: failures, count, at, by, changed, required, enabled
--   (passwordChangeFailures, passwordChangedAt, tokenCount, pinRequired).
--   Refused values (strings, any depth): an Argon2 hash ($argon2...), 64 hex digits (the shape of a
--   token hash), 'Bearer ...' and a JWT (eyJ...eyJ...).
CREATE FUNCTION club_audit_changes_ok_2(changes jsonb) RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  WITH RECURSIVE walk(node) AS (
    SELECT changes
    UNION ALL
    SELECT child.value
    FROM walk,
         LATERAL (
           SELECT e.value FROM jsonb_each(CASE WHEN jsonb_typeof(walk.node) = 'object' THEN walk.node ELSE '{}'::jsonb END) AS e
           UNION ALL
           SELECT a.value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(walk.node) = 'array' THEN walk.node ELSE '[]'::jsonb END) AS a
         ) AS child
  ),
  keys AS (
    SELECT k.name
    FROM walk,
         LATERAL jsonb_object_keys(CASE WHEN jsonb_typeof(walk.node) = 'object' THEN walk.node ELSE '{}'::jsonb END) AS k(name)
  ),
  words AS (
    SELECT string_to_array(trim(regexp_replace(lower(
             regexp_replace(regexp_replace(keys.name, '([a-z0-9])([A-Z])', '\1 \2', 'g'), '([A-Z]+)([A-Z][a-z])', '\1 \2', 'g')
           ), '[^a-z]+', ' ', 'g')), ' ') AS w
    FROM keys
  )
  SELECT NOT EXISTS (
           SELECT 1 FROM words
           WHERE (array_to_string(w, '') ~ '(password|passwd|passphrase|secret|token|hash|apikey|privatekey|signingkey|hmac|credential|authorization|cookie|bearer)'
                  OR w && ARRAY['pin', 'otp', 'jwt', 'cvv'])
             AND NOT (array_to_string(w, '') = 'mustchangepassword'
                      OR w[cardinality(w)] = ANY (ARRAY['failures', 'count', 'at', 'by', 'changed', 'required', 'enabled']))
         )
     AND NOT EXISTS (
           SELECT 1 FROM walk
           WHERE jsonb_typeof(node) = 'string'
             AND (node #>> '{}' ~ '^\$argon2'
                  OR node #>> '{}' ~ '^[0-9a-f]{64}$'
                  OR node #>> '{}' ~* '^bearer\s'
                  OR node #>> '{}' ~ '^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.')
         )
$$;
SELECT club_app_allow_function('club_audit_changes_ok_2(jsonb)'::regprocedure);

ALTER TABLE audit_log ADD CONSTRAINT audit_log_changes_keys_v2_check CHECK (club_audit_changes_ok_2(changes));
-- The 0003 rule (top-level keys only, refuses passwordChangeFailures) is replaced by the new one. The
-- old function stays in place, unused: guard functions are never replaced or dropped.
ALTER TABLE audit_log DROP CONSTRAINT audit_log_changes_keys_check;

-- ---------------------------------------------------------------------------------------------
-- 2. M2: settings
-- ---------------------------------------------------------------------------------------------

-- The last segment of the key names a secret noun (secret, password, passphrase, api_key,
-- private_key, access_key, signing_key, hmac, credential, token): the value must be encrypted.
-- Unless the segment is clearly a plain parameter: it ends in _ttl, _ttl_seconds, _days, _seconds,
-- _minutes, _enabled or _count (auth.access_token_ttl_seconds is plain, auth.refresh_token is not).
ALTER TABLE settings DROP CONSTRAINT settings_secret_key_check;
ALTER TABLE settings ADD CONSTRAINT settings_secret_key_check CHECK (
  encrypted_value IS NOT NULL
  OR substring(key from '[^.]+$') !~* '(secret|password|passwd|passphrase|api_?key|private_?key|access_?key|signing_?key|hmac|credential|token)'
  OR substring(key from '[^.]+$') ~* '_(ttl|ttl_seconds|days|seconds|minutes|enabled|count)$');

-- ---------------------------------------------------------------------------------------------
-- 3. L3: names, exact size cap
-- ---------------------------------------------------------------------------------------------

-- Also refused in names: soft hyphen, invisible operators and format characters (U+2060-U+206F),
-- Hangul fillers (U+115F, U+1160, U+3164), variation selectors (U+FE00-U+FE0F), tag characters
-- (U+E0000-U+E007F), and two white-space characters in a row. Accents, apostrophes, hyphens and
-- ordinary single spaces stay allowed; the zero-width joiner and non-joiner stay refused (0003).
ALTER TABLE organization ADD CONSTRAINT organization_name_hygiene2_check CHECK (
  name !~ '[\u00ad\u2060-\u206f\u3164\u115f\u1160\ufe00-\ufe0f\U000e0000-\U000e007f]' AND name !~ '[\s\u00a0]{2}');
ALTER TABLE branches ADD CONSTRAINT branches_name_hygiene2_check CHECK (
  name !~ '[\u00ad\u2060-\u206f\u3164\u115f\u1160\ufe00-\ufe0f\U000e0000-\U000e007f]' AND name !~ '[\s\u00a0]{2}');
ALTER TABLE operators ADD CONSTRAINT operators_display_name_hygiene2_check CHECK (
  display_name !~ '[\u00ad\u2060-\u206f\u3164\u115f\u1160\ufe00-\ufe0f\U000e0000-\U000e007f]' AND display_name !~ '[\s\u00a0]{2}');
ALTER TABLE permission_sets ADD CONSTRAINT permission_sets_name_hygiene2_check CHECK (
  name !~ '[\u00ad\u2060-\u206f\u3164\u115f\u1160\ufe00-\ufe0f\U000e0000-\U000e007f]' AND name !~ '[\s\u00a0]{2}');
ALTER TABLE operator_sessions ADD CONSTRAINT operator_sessions_device_label_hygiene2_check CHECK (
  device_label IS NULL OR (
    device_label !~ '[\u00ad\u2060-\u206f\u3164\u115f\u1160\ufe00-\ufe0f\U000e0000-\U000e007f]' AND device_label !~ '[\s\u00a0]{2}'));

-- The size of the stored response in bytes (the text form), not the in-memory size of the datum.
ALTER TABLE idempotency_keys DROP CONSTRAINT idempotency_keys_body_size_check;
ALTER TABLE idempotency_keys ADD CONSTRAINT idempotency_keys_body_size_check CHECK (octet_length(response_body::text) < 262144);

-- ---------------------------------------------------------------------------------------------
-- 4. L1, L2: session triggers
-- ---------------------------------------------------------------------------------------------

CREATE FUNCTION club_session_operator_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.operators o WHERE o.id = NEW.operator_id AND o.status = 'disabled') THEN
    RAISE EXCEPTION 'a disabled operator cannot have a new session' USING ERRCODE = 'CG004';
  END IF;
  RETURN NEW;
END
$$;

-- A refresh token that was replaced once is dead for good: it cannot be given to any session again.
-- The message names no value.
CREATE FUNCTION club_session_token_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.refresh_token_hash IS NOT DISTINCT FROM OLD.refresh_token_hash THEN
      RETURN NEW;
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM public.operator_session_retired_tokens r WHERE r.token_hash = NEW.refresh_token_hash) THEN
    RAISE EXCEPTION 'a retired refresh token cannot be used again' USING ERRCODE = 'CG004';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER operator_sessions_operator_guard BEFORE INSERT ON operator_sessions
  FOR EACH ROW EXECUTE FUNCTION club_session_operator_guard();
CREATE TRIGGER operator_sessions_token_guard BEFORE INSERT OR UPDATE ON operator_sessions
  FOR EACH ROW EXECUTE FUNCTION club_session_token_guard();
ALTER TABLE operator_sessions ENABLE ALWAYS TRIGGER operator_sessions_operator_guard;
ALTER TABLE operator_sessions ENABLE ALWAYS TRIGGER operator_sessions_token_guard;

SELECT club_app_lock_function('club_session_operator_guard()'::regprocedure);
SELECT club_app_lock_function('club_session_token_guard()'::regprocedure);
