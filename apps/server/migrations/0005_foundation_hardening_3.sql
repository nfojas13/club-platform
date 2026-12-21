-- 0005 foundation hardening, third round (P1-08 final audit of 0004). 0002 to 0004 are applied and
-- checksummed. As before, no guard function is replaced: stricter rules are new functions.
-- Decisions: docs/adr/0018-foundation-schema-decisions.md.
--
--   F1  a session cannot be created for an operator that is being disabled at the same moment
--       (the operator row is locked FOR SHARE, so a concurrent disable waits, and the revoke that
--       follows the disable sees the new session).
--   F3  club_audit_changes_ok_3: keys that name a secret but are allowed by their last word may hold
--       only boolean, number, null or an ISO-8601 timestamp; more secret-looking value shapes.
--   F4  settings: every dot segment of the key is tested; the plain-parameter suffix applies to the
--       secret noun it follows, not to the rest of the segment.
--
-- WARNING for a database with real audit rows: adding the new CHECK on audit_log validates every
-- existing row. A row whose changes hold a key or value that the new rule refuses makes this
-- migration fail. Check first (see the ADR, F6), because audit_log can never be updated.

-- ---------------------------------------------------------------------------------------------
-- 1. F1: lock the operator row while a session is created
-- ---------------------------------------------------------------------------------------------

-- 0004 has club_session_operator_guard (checks without a lock; it stays, it is harmless). This one
-- takes FOR SHARE on the operator row. The disable (an UPDATE of that row) needs a stronger lock,
-- so one of the two waits for the other: either the disable commits first and this trigger sees
-- the new status, or the session commits first and the revoke that follows the disable sees it.
CREATE FUNCTION club_session_operator_lock_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  operator_status text;
BEGIN
  SELECT o.status INTO operator_status
  FROM public.operators o
  WHERE o.id = NEW.operator_id
  FOR SHARE;
  -- No row: the foreign key reports it (23503). A row that is not active: refused here.
  IF FOUND AND operator_status <> 'active' THEN
    RAISE EXCEPTION 'only an active operator can have a new session' USING ERRCODE = 'CG004';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER operator_sessions_operator_lock_guard BEFORE INSERT ON operator_sessions
  FOR EACH ROW EXECUTE FUNCTION club_session_operator_lock_guard();
ALTER TABLE operator_sessions ENABLE ALWAYS TRIGGER operator_sessions_operator_lock_guard;
SELECT club_app_lock_function('club_session_operator_lock_guard()'::regprocedure);

-- ---------------------------------------------------------------------------------------------
-- 2. F3: audit changes, third version
-- ---------------------------------------------------------------------------------------------

-- Same key rule as club_audit_changes_ok_2 (words of the key; a secret word refuses the key unless
-- the key is mustChangePassword or its last word is failures, count, at, by, changed, required or
-- enabled). New:
--  * A key that names a secret but is allowed by that exemption is "strict": everything below it may
--    hold only boolean, number, null or an ISO-8601 timestamp string. Any other string is refused.
--  * Refused string values (any depth, tested after trimming): $argon2..., hex of 64 digits or more
--    in either case, Bearer ..., a JWT, and a base64 or base64url run of 40 or more characters that
--    has both a letter and a digit.
CREATE FUNCTION club_audit_changes_ok_3(changes jsonb) RETURNS boolean
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  WITH RECURSIVE walk(node, strict, refused) AS (
    SELECT changes, false, false
    UNION ALL
    SELECT child.value,
           walk.strict OR (child.bad AND child.exempt),
           child.bad AND NOT child.exempt
    FROM walk,
         LATERAL (
           SELECT e.value, k.bad, k.exempt
           FROM jsonb_each(CASE WHEN jsonb_typeof(walk.node) = 'object' THEN walk.node ELSE '{}'::jsonb END) AS e,
                LATERAL (
                  SELECT string_to_array(trim(regexp_replace(lower(
                           regexp_replace(regexp_replace(e.key, '([a-z0-9])([A-Z])', '\1 \2', 'g'), '([A-Z]+)([A-Z][a-z])', '\1 \2', 'g')
                         ), '[^a-z]+', ' ', 'g')), ' ') AS w
                ) AS x,
                LATERAL (
                  SELECT (array_to_string(x.w, '') ~ '(password|passwd|passphrase|secret|token|hash|apikey|privatekey|signingkey|hmac|credential|authorization|cookie|bearer)'
                          OR x.w && ARRAY['pin', 'otp', 'jwt', 'cvv']) AS bad,
                         (array_to_string(x.w, '') = 'mustchangepassword'
                          OR x.w[cardinality(x.w)] = ANY (ARRAY['failures', 'count', 'at', 'by', 'changed', 'required', 'enabled'])) AS exempt
                ) AS k
           UNION ALL
           SELECT a.value, false, false
           FROM jsonb_array_elements(CASE WHEN jsonb_typeof(walk.node) = 'array' THEN walk.node ELSE '[]'::jsonb END) AS a
         ) AS child
  ),
  strings AS (
    SELECT regexp_replace(node #>> '{}', '^\s+|\s+$', '', 'g') AS v, strict
    FROM walk
    WHERE jsonb_typeof(node) = 'string'
  )
  SELECT NOT EXISTS (SELECT 1 FROM walk WHERE refused)
     AND NOT EXISTS (
           SELECT 1 FROM strings
           WHERE v ~ '^\$argon2'
              OR v ~ '^[0-9a-fA-F]{64,}$'
              OR v ~* '^bearer\s'
              OR v ~ '^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.'
              OR (v ~ '^[A-Za-z0-9+/_-]{40,}={0,2}$' AND v ~ '[0-9]' AND v ~ '[A-Za-z]')
              OR (strict AND v !~ '^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?)?$')
         )
$$;
SELECT club_app_allow_function('club_audit_changes_ok_3(jsonb)'::regprocedure);

ALTER TABLE audit_log ADD CONSTRAINT audit_log_changes_keys_v3_check CHECK (club_audit_changes_ok_3(changes));
-- v3 is stricter than v2 in every respect, so v2 can go. Its function stays, unused.
ALTER TABLE audit_log DROP CONSTRAINT audit_log_changes_keys_v2_check;

-- ---------------------------------------------------------------------------------------------
-- 3. F4: settings keys
-- ---------------------------------------------------------------------------------------------

-- Every dot segment is tested, not only the last. The parameter suffix (_ttl, _ttl_seconds, _days,
-- _seconds, _minutes, _enabled, _count) removes the secret noun it follows and nothing else, so
-- auth.access_token_ttl_seconds is plain but secret_token_ttl is not (secret stays). The nouns are:
-- secret, password, passwd, passphrase, api_key, private_key, access_key, signing_key, hmac,
-- credential, token, cookie, jwt, bearer, otp, pin (otp, pin, jwt and bearer as whole words).
ALTER TABLE settings ADD CONSTRAINT settings_secret_key_v2_check CHECK (
  encrypted_value IS NOT NULL
  OR regexp_replace(
       key,
       '(secret|password|passwd|passphrase|api_?key|private_?key|access_?key|signing_?key|hmac|credential|token|cookie|otp|pin|jwt|bearer)_(ttl_seconds|ttl|days|seconds|minutes|enabled|count)(\.|$)',
       '\3', 'gi')
     !~* '(secret|password|passwd|passphrase|api_?key|private_?key|access_?key|signing_?key|hmac|credential|token|cookie|(^|[_.])(otp|pin|jwt|bearer)([_.]|$))');
ALTER TABLE settings DROP CONSTRAINT settings_secret_key_check;
