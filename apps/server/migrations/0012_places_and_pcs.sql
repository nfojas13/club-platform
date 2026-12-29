-- 0012 places and PCs (P2-04): host groups, seats, the PCs on them, setup keys, layouts and the PC
-- settings of a branch; the audit log's link to devices. Design: docs/architecture/03-database-schema.md
-- section 4, docs/adr/0023-device-identity-and-enrollment.md, 0026 and 0027.
--
-- Every row of a branch names it, and a reference to another row of a branch goes through
-- (id, branch_id), so that no row can point into another branch. branch_id cannot be changed,
-- except on devices (see there).
--
-- The immutable-column and final-row triggers reuse the guard functions of 0002. They, and the CHECKs
-- on the hashes and the audit actor, are in the start-up check's registry (src/db/guards.ts).

-- ---------------------------------------------------------------------------------------------
-- 1. Host groups (zones) [C]
-- ---------------------------------------------------------------------------------------------

CREATE TABLE host_groups (
  id uuid PRIMARY KEY,
  branch_id uuid NOT NULL REFERENCES branches (id),
  name text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  -- The target of the composite foreign keys.
  CONSTRAINT host_groups_id_branch_key UNIQUE (id, branch_id),
  CONSTRAINT host_groups_name_check CHECK (char_length(name) BETWEEN 1 AND 100
    AND name !~ '[\x01-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]'),
  CONSTRAINT host_groups_name_hygiene_check CHECK (
    name !~ '^[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]|[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]$'
    AND name !~ '[\u200b-\u200d\u2028\u2029\ufeff\u061c]'),
  CONSTRAINT host_groups_name_hygiene2_check CHECK (
    name !~ '[\u00ad\u2060-\u206f\u3164\u115f\u1160\ufe00-\ufe0f\U000e0000-\U000e007f]'
    AND name !~ '[\s\u00a0]{2}'),
  CONSTRAINT host_groups_version_check CHECK (version >= 1)
);
CREATE UNIQUE INDEX host_groups_branch_name_key ON host_groups (branch_id, lower(name));
CREATE TRIGGER host_groups_immutable BEFORE UPDATE ON host_groups
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('id', 'branch_id');

-- ---------------------------------------------------------------------------------------------
-- 2. Stations (seats) [C]
-- ---------------------------------------------------------------------------------------------

CREATE TABLE stations (
  id uuid PRIMARY KEY,
  branch_id uuid NOT NULL REFERENCES branches (id),
  host_group_id uuid,
  kind text NOT NULL DEFAULT 'host',
  number integer NOT NULL,
  name text NOT NULL,
  service_state text NOT NULL DEFAULT 'in_service',
  -- Staff locked the screen. It belongs to the seat, so it survives a reconnect and a new PC.
  staff_locked boolean NOT NULL DEFAULT false,
  lock_mode text NOT NULL DEFAULT 'follow_image',
  trial_release_minutes integer,
  -- A seat with history that is no longer shown. Its number is free again.
  retired boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT stations_id_branch_key UNIQUE (id, branch_id),
  -- A group in use cannot be deleted, and it is a group of the same branch.
  CONSTRAINT stations_host_group_fk FOREIGN KEY (host_group_id, branch_id)
    REFERENCES host_groups (id, branch_id),
  CONSTRAINT stations_kind_check CHECK (kind IN ('host', 'endpoint')),
  CONSTRAINT stations_number_check CHECK (number BETWEEN 1 AND 9999),
  CONSTRAINT stations_name_check CHECK (char_length(name) BETWEEN 1 AND 100
    AND name !~ '[\x01-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]'),
  CONSTRAINT stations_name_hygiene_check CHECK (
    name !~ '^[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]|[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]$'
    AND name !~ '[\u200b-\u200d\u2028\u2029\ufeff\u061c]'),
  CONSTRAINT stations_name_hygiene2_check CHECK (
    name !~ '[\u00ad\u2060-\u206f\u3164\u115f\u1160\ufe00-\ufe0f\U000e0000-\U000e007f]'
    AND name !~ '[\s\u00a0]{2}'),
  CONSTRAINT stations_service_state_check CHECK (
    service_state IN ('in_service', 'maintenance', 'out_of_order')),
  CONSTRAINT stations_lock_mode_check CHECK (lock_mode IN ('follow_image', 'lock_on', 'lock_off')),
  CONSTRAINT stations_trial_release_check CHECK (trial_release_minutes BETWEEN 1 AND 60),
  CONSTRAINT stations_version_check CHECK (version >= 1)
);
-- Also the lookup of the live map: the seats of a branch that are shown.
CREATE UNIQUE INDEX stations_branch_number_key ON stations (branch_id, number) WHERE NOT retired;
CREATE INDEX stations_host_group_idx ON stations (host_group_id) WHERE host_group_id IS NOT NULL;
CREATE TRIGGER stations_immutable BEFORE UPDATE ON stations
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('id', 'branch_id', 'kind');

-- ---------------------------------------------------------------------------------------------
-- 3. Devices and the PCs on seats [W]
-- ---------------------------------------------------------------------------------------------

-- A PC the server knows, by its MAC address (ADR 0023). Rows are never deleted: a blocked or
-- removed address is remembered so that it cannot add itself again.
--
-- branch_id can change, but only while the PC has no seat (hosts refers to (id, branch_id)): a
-- removed PC that is allowed again is added afresh in the branch of its setup key. "Allowed again
-- and not yet added" is status active with no hosts row.
CREATE TABLE devices (
  id uuid PRIMARY KEY,
  branch_id uuid NOT NULL REFERENCES branches (id),
  mac_address macaddr NOT NULL,
  status text NOT NULL DEFAULT 'active',
  -- As the PC last reported them, and the address the server saw.
  computer_name text,
  ip_address inet,
  client_version text,
  added_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  -- When a second connection with this address was last refused.
  duplicate_seen_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT devices_mac_address_key UNIQUE (mac_address),
  CONSTRAINT devices_id_branch_key UNIQUE (id, branch_id),
  -- Not all zero, and not multicast (the low bit of the first byte), which includes broadcast.
  CONSTRAINT devices_mac_address_check CHECK (
    mac_address <> '00:00:00:00:00:00'::macaddr
    AND (mac_address & '01:00:00:00:00:00'::macaddr) = '00:00:00:00:00:00'::macaddr),
  CONSTRAINT devices_status_check CHECK (status IN ('active', 'blocked', 'removed')),
  CONSTRAINT devices_computer_name_check CHECK (computer_name ~ '^[A-Za-z0-9._-]{1,63}$'),
  CONSTRAINT devices_client_version_check CHECK (
    client_version ~ '^\d{1,5}\.\d{1,5}\.\d{1,5}(\.\d{1,5})?$'),
  CONSTRAINT devices_version_check CHECK (version >= 1)
);
CREATE INDEX devices_branch_idx ON devices (branch_id);
CREATE TRIGGER devices_immutable BEFORE UPDATE ON devices
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('id', 'mac_address');

-- Which PC is on which seat. The primary key allows one PC per seat, the unique device one seat per
-- PC. Removing a PC deletes its row; replacing the hardware of a seat changes device_id.
CREATE TABLE hosts (
  station_id uuid PRIMARY KEY,
  branch_id uuid NOT NULL,
  device_id uuid NOT NULL,
  CONSTRAINT hosts_device_id_key UNIQUE (device_id),
  CONSTRAINT hosts_station_fk FOREIGN KEY (station_id, branch_id)
    REFERENCES stations (id, branch_id),
  CONSTRAINT hosts_device_fk FOREIGN KEY (device_id, branch_id)
    REFERENCES devices (id, branch_id)
);
CREATE TRIGGER hosts_immutable BEFORE UPDATE ON hosts
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('station_id', 'branch_id');

-- ---------------------------------------------------------------------------------------------
-- 4. Setup keys [W]
-- ---------------------------------------------------------------------------------------------

-- The key of a setup code (ADR 0027). The server keeps only SHA-256 of the 32 random bytes; the key
-- id is the first 16 hex digits of SHA-256 of that, which the CHECK holds to.
--
-- At most two live keys per branch: a live key takes slot 1 or 2, and each slot can be live once.
CREATE TABLE setup_keys (
  id uuid PRIMARY KEY,
  branch_id uuid NOT NULL REFERENCES branches (id),
  slot smallint NOT NULL,
  key_hash text NOT NULL,
  key_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CONSTRAINT setup_keys_key_hash_key UNIQUE (key_hash),
  CONSTRAINT setup_keys_key_id_key UNIQUE (key_id),
  CONSTRAINT setup_keys_slot_check CHECK (slot IN (1, 2)),
  CONSTRAINT setup_keys_key_hash_check CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT setup_keys_key_id_check CHECK (
    key_id = substr(encode(sha256(decode(key_hash, 'hex')), 'hex'), 1, 16))
);
CREATE UNIQUE INDEX setup_keys_live_slot_key ON setup_keys (branch_id, slot) WHERE revoked_at IS NULL;
CREATE INDEX setup_keys_branch_idx ON setup_keys (branch_id, created_at);
CREATE TRIGGER setup_keys_immutable BEFORE UPDATE ON setup_keys
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard(
    'id', 'branch_id', 'slot', 'key_hash', 'key_id', 'created_at');
-- A revoked key stays revoked.
CREATE TRIGGER setup_keys_revoked_final BEFORE UPDATE ON setup_keys
  FOR EACH ROW WHEN (OLD.revoked_at IS NOT NULL) EXECUTE FUNCTION club_system_row_guard();

-- ---------------------------------------------------------------------------------------------
-- 5. Layouts [C]
-- ---------------------------------------------------------------------------------------------

CREATE TABLE layouts (
  id uuid PRIMARY KEY,
  branch_id uuid NOT NULL REFERENCES branches (id),
  name text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT layouts_id_branch_key UNIQUE (id, branch_id),
  CONSTRAINT layouts_name_check CHECK (char_length(name) BETWEEN 1 AND 100
    AND name !~ '[\x01-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]'),
  CONSTRAINT layouts_name_hygiene_check CHECK (
    name !~ '^[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]|[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]$'
    AND name !~ '[\u200b-\u200d\u2028\u2029\ufeff\u061c]'),
  CONSTRAINT layouts_name_hygiene2_check CHECK (
    name !~ '[\u00ad\u2060-\u206f\u3164\u115f\u1160\ufe00-\ufe0f\U000e0000-\U000e007f]'
    AND name !~ '[\s\u00a0]{2}'),
  CONSTRAINT layouts_version_check CHECK (version >= 1)
);
CREATE UNIQUE INDEX layouts_branch_name_key ON layouts (branch_id, lower(name));
CREATE TRIGGER layouts_immutable BEFORE UPDATE ON layouts
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('id', 'branch_id');

-- Saving a layout replaces its items (delete and insert), so there is no UPDATE right.
CREATE TABLE layout_items (
  layout_id uuid NOT NULL,
  station_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  x integer NOT NULL,
  y integer NOT NULL,
  rotation integer NOT NULL DEFAULT 0,
  CONSTRAINT layout_items_pkey PRIMARY KEY (layout_id, station_id),
  CONSTRAINT layout_items_layout_fk FOREIGN KEY (layout_id, branch_id)
    REFERENCES layouts (id, branch_id) ON DELETE CASCADE,
  CONSTRAINT layout_items_station_fk FOREIGN KEY (station_id, branch_id)
    REFERENCES stations (id, branch_id) ON DELETE CASCADE,
  CONSTRAINT layout_items_x_check CHECK (x BETWEEN 0 AND 999),
  CONSTRAINT layout_items_y_check CHECK (y BETWEEN 0 AND 999),
  CONSTRAINT layout_items_rotation_check CHECK (rotation BETWEEN 0 AND 359)
);
CREATE INDEX layout_items_station_idx ON layout_items (station_id);

-- ---------------------------------------------------------------------------------------------
-- 6. PC settings of a branch [C]
-- ---------------------------------------------------------------------------------------------

-- A branch without a row has the defaults below; the server makes the row when it is first needed.
CREATE TABLE branch_pc_settings (
  branch_id uuid PRIMARY KEY REFERENCES branches (id),
  guest_sign_in_enabled boolean NOT NULL DEFAULT true,
  offline_timeout_seconds integer NOT NULL DEFAULT 180,
  -- Salted slow hash of the staff unlock code (ADR 0026). NULL: no code set.
  staff_code_hash text,
  -- The group of newly added seats.
  default_host_group_id uuid,
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT branch_pc_settings_default_group_fk FOREIGN KEY (default_host_group_id, branch_id)
    REFERENCES host_groups (id, branch_id),
  CONSTRAINT branch_pc_settings_offline_timeout_check CHECK (offline_timeout_seconds BETWEEN 60 AND 600),
  CONSTRAINT branch_pc_settings_staff_code_check CHECK (starts_with(staff_code_hash, '$argon2id$')),
  CONSTRAINT branch_pc_settings_version_check CHECK (version >= 1)
);
CREATE TRIGGER branch_pc_settings_immutable BEFORE UPDATE ON branch_pc_settings
  FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('branch_id');

-- The guards fire in replica mode too.
ALTER TABLE host_groups ENABLE ALWAYS TRIGGER host_groups_immutable;
ALTER TABLE stations ENABLE ALWAYS TRIGGER stations_immutable;
ALTER TABLE devices ENABLE ALWAYS TRIGGER devices_immutable;
ALTER TABLE hosts ENABLE ALWAYS TRIGGER hosts_immutable;
ALTER TABLE setup_keys ENABLE ALWAYS TRIGGER setup_keys_immutable;
ALTER TABLE setup_keys ENABLE ALWAYS TRIGGER setup_keys_revoked_final;
ALTER TABLE layouts ENABLE ALWAYS TRIGGER layouts_immutable;
ALTER TABLE branch_pc_settings ENABLE ALWAYS TRIGGER branch_pc_settings_immutable;

-- ---------------------------------------------------------------------------------------------
-- 7. The audit log and devices
-- ---------------------------------------------------------------------------------------------

-- A PC can be the source of an action (actor_type device; a member is customer, as before). In such a
-- row the actor is the PC named as the source. The old CHECK is replaced, which only adds a value: no
-- row can fail.
ALTER TABLE audit_log
  DROP CONSTRAINT audit_log_actor_type_check,
  ADD CONSTRAINT audit_log_actor_type_v2_check
    CHECK (actor_type IN ('operator', 'customer', 'device', 'system')),
  ADD CONSTRAINT audit_log_device_actor_check CHECK (
    actor_type <> 'device' OR (device_id IS NOT NULL AND actor_id IS NOT NULL AND actor_id = device_id)),
  ADD CONSTRAINT audit_log_device_id_fk FOREIGN KEY (device_id) REFERENCES devices (id);

-- ---------------------------------------------------------------------------------------------
-- 8. Rights of the application role
-- ---------------------------------------------------------------------------------------------

-- DELETE: a group or a layout staff delete, a seat without history, a PC taken off its seat.
SELECT club_app_privileges('public.host_groups', 'SELECT, INSERT, UPDATE, DELETE');
SELECT club_app_privileges('public.stations', 'SELECT, INSERT, UPDATE, DELETE');
SELECT club_app_privileges('public.devices', 'SELECT, INSERT, UPDATE');
SELECT club_app_privileges('public.hosts', 'SELECT, INSERT, UPDATE, DELETE');
SELECT club_app_privileges('public.setup_keys', 'SELECT, INSERT, UPDATE');
SELECT club_app_privileges('public.layouts', 'SELECT, INSERT, UPDATE, DELETE');
SELECT club_app_privileges('public.layout_items', 'SELECT, INSERT, DELETE');
SELECT club_app_privileges('public.branch_pc_settings', 'SELECT, INSERT, UPDATE');
