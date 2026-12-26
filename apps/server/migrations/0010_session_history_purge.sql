-- 0010 session history purge (P1-36). Decisions: docs/adr/0018-foundation-schema-decisions.md.
--
-- A session has ENDED when it was revoked or when expires_at passed (expires_at is the idle expiry and is
-- never later than absolute_expires_at): the earlier of the two. 90 days after that (human decision,
-- 2026-12-27) the session row and its retired tokens may be deleted. A live session and its retired
-- tokens are never touched: reuse detection needs them. audit_log is not touched.
--
-- The application role still has no DELETE on either table: it can only call the function below, which
-- decides what is old enough from the database clock.

-- The order in which ended sessions become old enough. least() ignores a NULL revoked_at.
CREATE INDEX operator_sessions_ended_idx ON operator_sessions ((least(expires_at, revoked_at)));

-- One bounded batch: at most batch_limit retired tokens and at most batch_limit sessions (100 to 50000,
-- default 5000). The caller repeats until it returns 0. A session is deleted only once no retired token
-- of it is left, so a session with very many tokens is emptied over several calls and the ON DELETE
-- CASCADE never turns one call into a huge delete. SKIP LOCKED: the purge never waits for a locked
-- session (another run, a disable or a password reset in progress). The other way round is not so:
-- disabling an operator or resetting a password also updates long-expired rows that are not revoked, so
-- it can wait briefly for a running batch that holds them.
-- The retention is never under 90 days, whatever is passed (NULL and negative values included).
-- The session must also not have been used for that long (last_used_at, which the session guard never
-- lets move backwards): the application role can write an old revoked_at, and without this clause it
-- could have a recently used session, and its retired tokens, deleted. The worker's overdue check
-- (hasOverdueSessions) deliberately omits the clause, so a row that is kept only because of it is
-- reported.
CREATE FUNCTION purge_session_history(retention interval, batch_limit integer) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  cutoff timestamptz := least(now() - retention, now() - interval '90 days');
  batch integer := least(greatest(coalesce(batch_limit, 5000), 100), 50000);
  doomed uuid[];
  total bigint;
  removed bigint;
BEGIN
  SELECT coalesce(array_agg(x.id), ARRAY[]::uuid[]) INTO doomed FROM (
    SELECT s.id FROM public.operator_sessions s
    WHERE least(s.expires_at, s.revoked_at) < cutoff
      AND s.last_used_at < cutoff
    ORDER BY least(s.expires_at, s.revoked_at)
    LIMIT batch
    FOR UPDATE SKIP LOCKED) AS x;
  DELETE FROM public.operator_session_retired_tokens r
  WHERE r.token_hash IN (
    SELECT t.token_hash FROM public.operator_session_retired_tokens t
    WHERE t.session_id = ANY (doomed)
    LIMIT batch);
  GET DIAGNOSTICS total = ROW_COUNT;
  DELETE FROM public.operator_sessions s
  WHERE s.id = ANY (doomed)
    AND NOT EXISTS (SELECT 1 FROM public.operator_session_retired_tokens r WHERE r.session_id = s.id);
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN total + removed;
END
$$;

SELECT club_app_allow_function('purge_session_history(interval, integer)'::regprocedure);
