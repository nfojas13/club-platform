-- 0006 outbox delivery state (P1-13): what the dispatcher needs on outbox_deliveries to give each
-- consumer every event at least once, even when a worker is killed in the middle of a delivery.
-- Design: docs/adr/0006-idempotency-locking-and-outbox.md, docs/architecture/02-system-architecture.md
-- section 4, apps/server/README.md "Outbox".
--
--   lease_token, leased_until  a worker that claims a delivery takes a lease; when the worker dies
--                              the lease runs out and another worker claims the row again. The
--                              token fences the result: only the holder of the current lease can
--                              mark the row delivered or failed.
--   last_error                 a short, sanitised reason (error class and code), never SQL, a
--                              message or a value; the full detail is not stored.
--   delivered_at, failed_at    when the delivery reached its end state.
--
-- Rights are unchanged (0002): outbox_deliveries is [W] (SELECT, INSERT, UPDATE for the application
-- role, no DELETE), outbox_events is SELECT and INSERT only.

ALTER TABLE outbox_deliveries
  ADD COLUMN lease_token uuid,
  ADD COLUMN leased_until timestamptz,
  ADD COLUMN last_error text,
  ADD COLUMN delivered_at timestamptz,
  ADD COLUMN failed_at timestamptz,
  ADD CONSTRAINT outbox_deliveries_lease_check CHECK ((lease_token IS NULL) = (leased_until IS NULL)),
  ADD CONSTRAINT outbox_deliveries_last_error_check CHECK (char_length(last_error) <= 300),
  -- A delivery that has ended holds no lease.
  ADD CONSTRAINT outbox_deliveries_lease_state_check CHECK (status = 'pending' OR lease_token IS NULL);

-- The dispatcher looks for leases that ran out, per consumer, in every round.
CREATE INDEX outbox_deliveries_leased_idx ON outbox_deliveries (consumer, leased_until)
  WHERE status = 'pending' AND leased_until IS NOT NULL;

-- The list of failed deliveries that a person looks at (newest first).
CREATE INDEX outbox_deliveries_failed_idx ON outbox_deliveries (failed_at DESC, event_id, consumer)
  WHERE status = 'failed';
