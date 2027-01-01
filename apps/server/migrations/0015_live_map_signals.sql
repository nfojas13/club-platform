-- 0015 the live map's signals (P2-14). Design: docs/adr/0019-websocket-gateway.md, "Live map events".
--
-- A signal says which seat to read again, never what changed. PostgreSQL delivers it after the
-- commit, never after a rollback, and drops identical ones of one transaction. The API reads the
-- seat and sends its whole state. No table or row changes here.
--
-- The functions and triggers are in the start-up check's registry (src/db/guards.ts): a lost trigger
-- would leave seats silently wrong. An error in one would refuse the write, so each does no more
-- than one lookup and pg_notify.

CREATE FUNCTION club_map_station_signal() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  PERFORM pg_notify('club_map',
    json_build_object('branchId', NEW.branch_id, 'stationId', NEW.id)::text);
  RETURN NULL;
END
$$;

CREATE FUNCTION club_map_session_signal() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  -- After a move the old seat too.
  IF TG_OP = 'UPDATE' THEN
    IF OLD.station_id IS DISTINCT FROM NEW.station_id THEN
      PERFORM pg_notify('club_map',
        json_build_object('branchId', OLD.branch_id, 'stationId', OLD.station_id)::text);
    END IF;
  END IF;
  PERFORM pg_notify('club_map', json_build_object(
    'branchId', NEW.branch_id, 'stationId', NEW.station_id, 'sessionId', NEW.id)::text);
  RETURN NULL;
END
$$;

CREATE FUNCTION club_map_host_signal() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  seat record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    seat := OLD;
  ELSE
    seat := NEW;
  END IF;
  PERFORM pg_notify('club_map',
    json_build_object('branchId', seat.branch_id, 'stationId', seat.station_id)::text);
  RETURN NULL;
END
$$;

CREATE FUNCTION club_map_device_signal() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  seat record;
BEGIN
  SELECT h.branch_id, h.station_id INTO seat FROM public.hosts h WHERE h.device_id = NEW.id;
  IF FOUND THEN
    PERFORM pg_notify('club_map',
      json_build_object('branchId', seat.branch_id, 'stationId', seat.station_id)::text);
  END IF;
  RETURN NULL;
END
$$;

-- A start locks the member's row FOR SHARE, so it and a rename wait for each other, and with READ
-- COMMITTED, which every writer uses, this lookup misses no session.
CREATE FUNCTION club_map_customer_signal() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  seat record;
BEGIN
  SELECT s.branch_id, s.station_id INTO seat FROM public.sessions s
    WHERE s.customer_id = NEW.id AND s.status <> 'ended';
  IF FOUND THEN
    PERFORM pg_notify('club_map',
      json_build_object('branchId', seat.branch_id, 'stationId', seat.station_id)::text);
  END IF;
  RETURN NULL;
END
$$;

SELECT club_app_lock_function('club_map_station_signal()'::regprocedure);
SELECT club_app_lock_function('club_map_session_signal()'::regprocedure);
SELECT club_app_lock_function('club_map_host_signal()'::regprocedure);
SELECT club_app_lock_function('club_map_device_signal()'::regprocedure);
SELECT club_app_lock_function('club_map_customer_signal()'::regprocedure);

-- The WHEN conditions keep a heartbeat (last_seen_at) and other unseen changes silent.
CREATE TRIGGER stations_map_insert AFTER INSERT ON stations
  FOR EACH ROW EXECUTE FUNCTION club_map_station_signal();
CREATE TRIGGER stations_map_update AFTER UPDATE ON stations
  FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*)
  EXECUTE FUNCTION club_map_station_signal();
CREATE TRIGGER sessions_map_insert AFTER INSERT ON sessions
  FOR EACH ROW EXECUTE FUNCTION club_map_session_signal();
CREATE TRIGGER sessions_map_update AFTER UPDATE ON sessions
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status
    OR OLD.station_id IS DISTINCT FROM NEW.station_id
    OR OLD.version IS DISTINCT FROM NEW.version)
  EXECUTE FUNCTION club_map_session_signal();
CREATE TRIGGER hosts_map_insert AFTER INSERT ON hosts
  FOR EACH ROW EXECUTE FUNCTION club_map_host_signal();
CREATE TRIGGER hosts_map_delete AFTER DELETE ON hosts
  FOR EACH ROW EXECUTE FUNCTION club_map_host_signal();
CREATE TRIGGER hosts_map_update AFTER UPDATE ON hosts
  FOR EACH ROW WHEN (OLD.device_id IS DISTINCT FROM NEW.device_id)
  EXECUTE FUNCTION club_map_host_signal();
CREATE TRIGGER devices_map_update AFTER UPDATE ON devices
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status
    OR OLD.client_version IS DISTINCT FROM NEW.client_version
    OR OLD.duplicate_seen_at IS DISTINCT FROM NEW.duplicate_seen_at)
  EXECUTE FUNCTION club_map_device_signal();
CREATE TRIGGER customers_map_update AFTER UPDATE ON customers
  FOR EACH ROW WHEN (OLD.display_name IS DISTINCT FROM NEW.display_name)
  EXECUTE FUNCTION club_map_customer_signal();

ALTER TABLE stations ENABLE ALWAYS TRIGGER stations_map_insert;
ALTER TABLE stations ENABLE ALWAYS TRIGGER stations_map_update;
ALTER TABLE sessions ENABLE ALWAYS TRIGGER sessions_map_insert;
ALTER TABLE sessions ENABLE ALWAYS TRIGGER sessions_map_update;
ALTER TABLE hosts ENABLE ALWAYS TRIGGER hosts_map_insert;
ALTER TABLE hosts ENABLE ALWAYS TRIGGER hosts_map_delete;
ALTER TABLE hosts ENABLE ALWAYS TRIGGER hosts_map_update;
ALTER TABLE devices ENABLE ALWAYS TRIGGER devices_map_update;
ALTER TABLE customers ENABLE ALWAYS TRIGGER customers_map_update;
