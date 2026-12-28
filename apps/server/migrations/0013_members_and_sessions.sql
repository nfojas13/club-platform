-- 0013 members and sessions (P2-05): customers, play sessions and their events, commands to seats,
-- and member sign-in attempts apart from operator ones. Design: docs/architecture/03-database-schema.md
-- section 4, docs/adr/0024-session-authority-offline-and-restart.md and 0027.
--
-- The immutable-column and final-row triggers and the password hash CHECK are in the start-up check's
-- registry (src/db/guards.ts).
--
-- Nothing here is money. Phase 3 adds sessions.billing_period_id and sessions.next_charge_at.

-- ---------------------------------------------------------------------------------------------
-- 1. Customers: members and guests [C]
-- ---------------------------------------------------------------------------------------------

-- Members belong to the whole club (ADR 0027); home_branch_id says where they were made. A guest
-- has no name to sign in with and no password. Rows are never deleted: Phase 3 keeps a money trail,
-- and an erasure request anonymizes the row.
CREATE TABLE customers (
  id uuid PRIMARY KEY,
  home_branch_id uuid NOT NULL REFERENCES branches (id),
  kind text NOT NULL,
  username text,
  display_name text NOT NULL,
  password_hash text,
  status text NOT NULL DEFAULT 'active',
  must_change_password boolean NOT NULL DEFAULT false,
  -- When the member agreed to the club storing their data.
  consent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT customers_kind_check CHECK (kind IN ('member', 'guest')),
  CONSTRAINT customers_status_check CHECK (status IN ('active', 'disabled')),
  -- A member has a username, a password and recorded consent; a guest has none of them.
  CONSTRAINT customers_kind_fields_check CHECK (
    CASE kind
      WHEN 'member' THEN username IS NOT NULL AND password_hash IS NOT NULL AND consent_at IS NOT NULL
      ELSE username IS NULL AND password_hash IS NULL AND consent_at IS NULL AND NOT must_change_password
    END),
  CONSTRAINT customers_username_check CHECK (username ~ '^[A-Za-z0-9._-]{3,64}$'),
  CONSTRAINT customers_display_name_check CHECK (char_length(display_name) BETWEEN 1 AND 100
    AND display_name !~ '[\x01-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]'),
  CONSTRAINT customers_display_name_hygiene_check CHECK (
    display_name !~ '^[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]|[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]$'
    AND display_name !~ '[\u200b-\u200d\u2028\u2029\ufeff\u061c]'),
  CONSTRAINT customers_display_name_hygiene2_check CHECK (
    display_name !~ '[\u00ad\u2060-\u206f\u3164\u115f\u1160\ufe00-\ufe0f\U000e0000-\U000e007f]'
    AND display_name !~ '[\s\u00a0]{2}'),
  CONSTRAINT customers_password_hash_check CHECK (starts_with(password_hash, '$argon2id$')),
  CONSTRAINT customers_version_check CHECK (version >= 1)
);
-- Guests have no username, and NULLs do not collide.
CREATE UNIQUE INDEX customers_username_lower_key ON customers (lower(username));
CREATE TRIGGER customers_immutable BEFORE UPDATE ON customers
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('id', 'kind', 'consent_at', 'created_at');

-- ---------------------------------------------------------------------------------------------
-- 2. Sessions [W]
-- ---------------------------------------------------------------------------------------------

-- Who sat where and when. Times are from the database clock. An ended session never changes.
CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  branch_id uuid NOT NULL REFERENCES branches (id),
  station_id uuid NOT NULL,
  customer_id uuid NOT NULL REFERENCES customers (id),
  status text NOT NULL DEFAULT 'active',
  started_at timestamptz NOT NULL DEFAULT now(),
  started_by text NOT NULL,
  started_by_operator_id uuid REFERENCES operators (id),
  -- The boot of the PC it runs on: another boot id means a reboot, not a lost connection (ADR 0024).
  boot_id uuid NOT NULL,
  pending_since timestamptz,
  ended_at timestamptz,
  end_reason text,
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT sessions_id_branch_key UNIQUE (id, branch_id),
  CONSTRAINT sessions_station_fk FOREIGN KEY (station_id, branch_id)
    REFERENCES stations (id, branch_id),
  CONSTRAINT sessions_status_check CHECK (status IN ('suspended', 'active', 'pending', 'ended')),
  CONSTRAINT sessions_started_by_check CHECK (started_by IN ('pc', 'operator')),
  CONSTRAINT sessions_operator_check CHECK ((started_by = 'operator') = (started_by_operator_id IS NOT NULL)),
  CONSTRAINT sessions_pending_check CHECK (
    (status <> 'pending' OR pending_since IS NOT NULL)
    AND (status NOT IN ('active', 'suspended') OR pending_since IS NULL)),
  CONSTRAINT sessions_ended_check CHECK (
    (status = 'ended') = (ended_at IS NOT NULL) AND (ended_at IS NULL) = (end_reason IS NULL)),
  CONSTRAINT sessions_ended_at_check CHECK (ended_at >= started_at),
  CONSTRAINT sessions_end_reason_check CHECK (end_reason IN (
    'signed_out', 'ended_by_operator', 'operator_restart', 'operator_shutdown', 'connection_lost',
    'pc_rebooted', 'signed_in_elsewhere', 'member_disabled', 'pc_blocked', 'pc_removed',
    'recovery_code_used')),
  CONSTRAINT sessions_version_check CHECK (version >= 1)
);
-- One session that has not ended per customer and per seat. The second is also the live map's lookup.
CREATE UNIQUE INDEX sessions_open_customer_key ON sessions (customer_id) WHERE status <> 'ended';
CREATE UNIQUE INDEX sessions_open_station_key ON sessions (station_id) WHERE status <> 'ended';
-- The job that ends sessions of PCs that stayed away.
CREATE INDEX sessions_pending_idx ON sessions (pending_since) WHERE status = 'pending';
CREATE INDEX sessions_station_idx ON sessions (station_id, started_at);
CREATE INDEX sessions_customer_idx ON sessions (customer_id, started_at);
CREATE TRIGGER sessions_immutable BEFORE UPDATE ON sessions
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard(
    'id', 'branch_id', 'customer_id', 'started_at', 'started_by', 'started_by_operator_id');
CREATE TRIGGER sessions_ended_final BEFORE UPDATE ON sessions
  FOR EACH ROW WHEN (OLD.status = 'ended') EXECUTE FUNCTION club_system_row_guard();
ALTER TABLE customers ENABLE ALWAYS TRIGGER customers_immutable;
ALTER TABLE sessions ENABLE ALWAYS TRIGGER sessions_immutable;
ALTER TABLE sessions ENABLE ALWAYS TRIGGER sessions_ended_final;

-- ---------------------------------------------------------------------------------------------
-- 3. Session events [F]
-- ---------------------------------------------------------------------------------------------

-- One row for every change of a session, with the seat and its host group at that moment. The group
-- has no foreign key on purpose: it is history, and a group that no seat uses can still be deleted.
CREATE TABLE session_events (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  type text NOT NULL,
  station_id uuid NOT NULL,
  host_group_id uuid,
  end_reason text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT session_events_session_fk FOREIGN KEY (session_id, branch_id)
    REFERENCES sessions (id, branch_id),
  CONSTRAINT session_events_station_fk FOREIGN KEY (station_id, branch_id)
    REFERENCES stations (id, branch_id),
  CONSTRAINT session_events_type_check CHECK (type IN ('started', 'moved', 'pending', 'resumed', 'ended')),
  CONSTRAINT session_events_end_reason_check CHECK (
    (type = 'ended') = (end_reason IS NOT NULL)
    AND end_reason IN (
      'signed_out', 'ended_by_operator', 'operator_restart', 'operator_shutdown', 'connection_lost',
      'pc_rebooted', 'signed_in_elsewhere', 'member_disabled', 'pc_blocked', 'pc_removed',
      'recovery_code_used'))
);
CREATE INDEX session_events_session_idx ON session_events (session_id, occurred_at);
-- A session starts once and ends once, whatever a retried job does.
CREATE UNIQUE INDEX session_events_once_key ON session_events (session_id, type)
  WHERE type IN ('started', 'ended');
SELECT club_append_only('public.session_events');

-- ---------------------------------------------------------------------------------------------
-- 4. Commands of staff to a seat [W]
-- ---------------------------------------------------------------------------------------------

-- lock and unlock change the seat (applied). message, restart and shutdown are sent once and expire,
-- never queued (ADR 0024); the PC may report what became of them. wake goes through the LAN helper.
CREATE TABLE host_commands (
  id uuid PRIMARY KEY,
  branch_id uuid NOT NULL,
  station_id uuid NOT NULL,
  type text NOT NULL,
  message text,
  status text NOT NULL,
  requested_by uuid NOT NULL REFERENCES operators (id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  result_at timestamptz,
  CONSTRAINT host_commands_station_fk FOREIGN KEY (station_id, branch_id)
    REFERENCES stations (id, branch_id),
  CONSTRAINT host_commands_type_check CHECK (
    type IN ('lock', 'unlock', 'message', 'restart', 'shutdown', 'wake')),
  -- Line breaks are allowed; other control characters and bidirectional controls are not.
  CONSTRAINT host_commands_message_check CHECK (
    (type = 'message') = (message IS NOT NULL) AND char_length(message) BETWEEN 1 AND 300
    AND message !~ '[\x01-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]'),
  CONSTRAINT host_commands_status_check CHECK (
    status IN ('applied', 'sent', 'done', 'expired', 'duplicate', 'failed')
    AND (type IN ('lock', 'unlock')) = (status = 'applied')),
  CONSTRAINT host_commands_expires_check CHECK (
    (type IN ('message', 'restart', 'shutdown')) = (expires_at IS NOT NULL)),
  CONSTRAINT host_commands_result_check CHECK (
    (status IN ('done', 'expired', 'duplicate', 'failed')) = (result_at IS NOT NULL))
);
CREATE INDEX host_commands_station_idx ON host_commands (station_id, requested_at);
CREATE TRIGGER host_commands_immutable BEFORE UPDATE ON host_commands
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard(
    'id', 'branch_id', 'station_id', 'type', 'message', 'requested_by', 'requested_at', 'expires_at');
ALTER TABLE host_commands ENABLE ALWAYS TRIGGER host_commands_immutable;

-- ---------------------------------------------------------------------------------------------
-- 5. Sign-in and staff code attempts at a PC
-- ---------------------------------------------------------------------------------------------

-- Tries at a PC have kinds of their own. Every count of the operator sign-in asks for kind 'login',
-- so these never lock or delay an operator of the same name or address, and the other way round.
--   customer_login  a member's password, at /client/login and /client/change-password (the contract
--                   counts both in the same layers). identifier_hash: the user name.
--   staff_unlock    the staff unlock code (P2-08: limited per PC and per branch). identifier_hash:
--                   the branch.
-- device_id is the PC they were typed at; exactly these two kinds have one.
ALTER TABLE login_attempts
  ADD COLUMN device_id uuid REFERENCES devices (id),
  DROP CONSTRAINT login_attempts_kind_check,
  ADD CONSTRAINT login_attempts_kind_check
    CHECK (kind IN ('login', 'password_change', 'customer_login', 'staff_unlock')),
  ADD CONSTRAINT login_attempts_device_check
    CHECK ((device_id IS NOT NULL) = (kind IN ('customer_login', 'staff_unlock')));

-- ---------------------------------------------------------------------------------------------
-- 6. Rights of the application role
-- ---------------------------------------------------------------------------------------------

-- No DELETE: none of these is removed by the server.
SELECT club_app_privileges('public.customers', 'SELECT, INSERT, UPDATE');
SELECT club_app_privileges('public.sessions', 'SELECT, INSERT, UPDATE');
SELECT club_app_privileges('public.session_events', 'SELECT, INSERT');
SELECT club_app_privileges('public.host_commands', 'SELECT, INSERT, UPDATE');
