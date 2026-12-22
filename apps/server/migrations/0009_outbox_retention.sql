-- 0009 outbox retention (P1-13 re-audit).
--
--   L-C  A delivered delivery has a delivery time. Rows that violate this cannot be repaired (a delivered
--        row is final, 0008), so the constraint is added validated: on a database that holds such a row
--        this migration fails and nothing is applied. The dispatcher has always set delivered_at, so only
--        a hand-made row can do that; look at it first.
--   M-B  purge_outbox (0008) also deleted events that never had a delivery, after 7 days. Whether the
--        outbox is a transient queue or a replayable log is not decided (README, Outbox). Until it is,
--        purge_outbox_2 keeps an event without deliveries much longer (default 180 days, never under 30)
--        and works in batches. purge_outbox stays as it is, but the application role may no longer run it.
--   L-D  purge_outbox_2 deletes at most `batch_limit` deliveries per call; the caller repeats until 0.

ALTER TABLE outbox_deliveries
  ADD CONSTRAINT outbox_deliveries_delivered_check CHECK (status <> 'delivered' OR delivered_at IS NOT NULL);

CREATE FUNCTION purge_outbox_2(retention interval, empty_event_retention interval, batch_limit integer) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  cutoff timestamptz := now() - greatest(retention, interval '7 days');
  empty_cutoff timestamptz := now() - greatest(empty_event_retention, interval '30 days');
  batch integer := least(greatest(coalesce(batch_limit, 5000), 100), 50000);
  purged uuid[];
  total bigint;
  removed bigint;
BEGIN
  -- Delivered deliveries that are old enough, at most one batch.
  WITH gone AS (
    DELETE FROM public.outbox_deliveries d
    WHERE (d.event_id, d.consumer) IN (
      SELECT x.event_id, x.consumer FROM public.outbox_deliveries x
      WHERE x.status = 'delivered' AND x.delivered_at < cutoff
      ORDER BY x.delivered_at
      LIMIT batch)
    RETURNING d.event_id
  )
  SELECT coalesce(array_agg(DISTINCT event_id), ARRAY[]::uuid[]), count(*) INTO purged, total FROM gone;
  -- An event whose deliveries are all gone now (it had some: it is in the list). A pending or failed
  -- delivery keeps it.
  DELETE FROM public.outbox_events e
  WHERE e.id = ANY (purged)
    AND NOT EXISTS (SELECT 1 FROM public.outbox_deliveries d WHERE d.event_id = e.id);
  GET DIAGNOSTICS removed = ROW_COUNT;
  total := total + removed;
  -- An event that never had a delivery (or lost them all earlier), only when it is really old.
  DELETE FROM public.outbox_events e
  WHERE e.id IN (
    SELECT x.id FROM public.outbox_events x
    WHERE x.occurred_at < empty_cutoff
      AND NOT EXISTS (SELECT 1 FROM public.outbox_deliveries d WHERE d.event_id = x.id)
    ORDER BY x.occurred_at
    LIMIT batch);
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN total + removed;
END
$$;

SELECT club_app_allow_function('purge_outbox_2(interval, interval, integer)'::regprocedure);
SELECT club_app_lock_function('purge_outbox(interval)'::regprocedure);
