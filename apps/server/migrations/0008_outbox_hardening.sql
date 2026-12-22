-- 0008 outbox hardening (P1-13 review): a guard on the delivery states, and the retention purge.
--
--   club_outbox_delivery_guard  BEFORE UPDATE on outbox_deliveries. A delivered row is final. A failed
--                               row may only go back to pending as a fresh start (the retry functions:
--                               attempts 0, no failure time, no lease). A pending row may stay
--                               pending, or become delivered or failed. The application role needs
--                               UPDATE for all of this, so the rule lives in the database.
--   purge_outbox(retention)     deletes delivered deliveries older than the retention, then the events
--                               that no delivery needs any more. Never a pending or failed delivery.
--                               The retention is never shorter than 7 days, whatever is passed.

CREATE FUNCTION club_outbox_delivery_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF OLD.status = 'delivered' THEN
    RAISE EXCEPTION 'a delivered outbox delivery is final' USING ERRCODE = 'CG004';
  END IF;
  IF OLD.status = 'failed' AND NOT (
       NEW.status = 'pending' AND NEW.attempts = 0 AND NEW.failed_at IS NULL
       AND NEW.lease_token IS NULL AND NEW.delivered_at IS NULL) THEN
    RAISE EXCEPTION 'a failed outbox delivery can only be put back to pending as a fresh start' USING ERRCODE = 'CG004';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER outbox_deliveries_guard BEFORE UPDATE ON outbox_deliveries
  FOR EACH ROW EXECUTE FUNCTION club_outbox_delivery_guard();
ALTER TABLE outbox_deliveries ENABLE ALWAYS TRIGGER outbox_deliveries_guard;

CREATE FUNCTION purge_outbox(retention interval) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  cutoff timestamptz := now() - greatest(retention, interval '7 days');
  removed bigint;
  total bigint;
BEGIN
  DELETE FROM public.outbox_deliveries WHERE status = 'delivered' AND delivered_at < cutoff;
  GET DIAGNOSTICS total = ROW_COUNT;
  -- An event with no delivery left, or that never had one, and that is old enough.
  DELETE FROM public.outbox_events e
  WHERE e.occurred_at < cutoff
    AND NOT EXISTS (SELECT 1 FROM public.outbox_deliveries d WHERE d.event_id = e.id);
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN total + removed;
END
$$;

SELECT club_app_lock_function('club_outbox_delivery_guard()'::regprocedure);
SELECT club_app_allow_function('purge_outbox(interval)'::regprocedure);
