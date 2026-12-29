import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  inet,
  integer,
  macaddr,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { cleanText, matches, nameHygiene, nameHygiene2 } from './helpers.js';
import { branches } from './organization.js';

/*
 * Places and PCs (migration 0012). A reference to another row of a branch goes through
 * (id, branch_id), so that no row can point into another branch.
 */

/** [C] A zone of a branch, for example VIP. */
export const hostGroups = pgTable(
  'host_groups',
  {
    id: uuid('id').primaryKey(),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id),
    name: text('name').notNull(),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    unique('host_groups_id_branch_key').on(t.id, t.branchId),
    check('host_groups_name_check', cleanText(t.name, 100)),
    check('host_groups_name_hygiene_check', nameHygiene(t.name)),
    check('host_groups_name_hygiene2_check', nameHygiene2(t.name)),
    check('host_groups_version_check', sql`${t.version} >= 1`),
    uniqueIndex('host_groups_branch_name_key').on(t.branchId, sql`lower(${t.name})`),
  ],
);

/** [C] A seat. `retired` keeps one with history off the map and frees its number. */
export const stations = pgTable(
  'stations',
  {
    id: uuid('id').primaryKey(),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id),
    hostGroupId: uuid('host_group_id'),
    kind: text('kind').notNull().default('host'),
    number: integer('number').notNull(),
    name: text('name').notNull(),
    serviceState: text('service_state').notNull().default('in_service'),
    staffLocked: boolean('staff_locked').notNull().default(false),
    lockMode: text('lock_mode').notNull().default('follow_image'),
    trialReleaseMinutes: integer('trial_release_minutes'),
    retired: boolean('retired').notNull().default(false),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    unique('stations_id_branch_key').on(t.id, t.branchId),
    foreignKey({
      name: 'stations_host_group_fk',
      columns: [t.hostGroupId, t.branchId],
      foreignColumns: [hostGroups.id, hostGroups.branchId],
    }),
    check('stations_kind_check', sql`${t.kind} IN ('host', 'endpoint')`),
    check('stations_number_check', sql`${t.number} BETWEEN 1 AND 9999`),
    check('stations_name_check', cleanText(t.name, 100)),
    check('stations_name_hygiene_check', nameHygiene(t.name)),
    check('stations_name_hygiene2_check', nameHygiene2(t.name)),
    check(
      'stations_service_state_check',
      sql`${t.serviceState} IN ('in_service', 'maintenance', 'out_of_order')`,
    ),
    check(
      'stations_lock_mode_check',
      sql`${t.lockMode} IN ('follow_image', 'lock_on', 'lock_off')`,
    ),
    check('stations_trial_release_check', sql`${t.trialReleaseMinutes} BETWEEN 1 AND 60`),
    check('stations_version_check', sql`${t.version} >= 1`),
    uniqueIndex('stations_branch_number_key')
      .on(t.branchId, t.number)
      .where(sql`NOT ${t.retired}`),
    index('stations_host_group_idx')
      .on(t.hostGroupId)
      .where(sql`${t.hostGroupId} IS NOT NULL`),
  ],
);

/**
 * [W] A PC known by its MAC address (ADR 0023). Never deleted. `branchId` can change only while the
 * PC is on no seat.
 */
export const devices = pgTable(
  'devices',
  {
    id: uuid('id').primaryKey(),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id),
    macAddress: macaddr('mac_address').notNull(),
    status: text('status').notNull().default('active'),
    computerName: text('computer_name'),
    ipAddress: inet('ip_address'),
    clientVersion: text('client_version'),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    duplicateSeenAt: timestamp('duplicate_seen_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    unique('devices_mac_address_key').on(t.macAddress),
    unique('devices_id_branch_key').on(t.id, t.branchId),
    check(
      'devices_mac_address_check',
      sql`${t.macAddress} <> '00:00:00:00:00:00'::macaddr AND (${t.macAddress} & '01:00:00:00:00:00'::macaddr) = '00:00:00:00:00:00'::macaddr`,
    ),
    check('devices_status_check', sql`${t.status} IN ('active', 'blocked', 'removed')`),
    check('devices_computer_name_check', matches(t.computerName, '^[A-Za-z0-9._-]{1,63}$')),
    check(
      'devices_client_version_check',
      matches(t.clientVersion, String.raw`^\d{1,5}\.\d{1,5}\.\d{1,5}(\.\d{1,5})?$`),
    ),
    check('devices_version_check', sql`${t.version} >= 1`),
    index('devices_branch_idx').on(t.branchId),
  ],
);

/** [W] Which PC is on which seat: one PC per seat and one seat per PC. */
export const hosts = pgTable(
  'hosts',
  {
    stationId: uuid('station_id').primaryKey(),
    branchId: uuid('branch_id').notNull(),
    deviceId: uuid('device_id').notNull(),
  },
  (t) => [
    unique('hosts_device_id_key').on(t.deviceId),
    foreignKey({
      name: 'hosts_station_fk',
      columns: [t.stationId, t.branchId],
      foreignColumns: [stations.id, stations.branchId],
    }),
    foreignKey({
      name: 'hosts_device_fk',
      columns: [t.deviceId, t.branchId],
      foreignColumns: [devices.id, devices.branchId],
    }),
  ],
);

/** [W] A setup key of a branch, stored as a hash. At most two live ones: `slot` 1 and 2. */
export const setupKeys = pgTable(
  'setup_keys',
  {
    id: uuid('id').primaryKey(),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id),
    slot: smallint('slot').notNull(),
    keyHash: text('key_hash').notNull(),
    keyId: text('key_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    unique('setup_keys_key_hash_key').on(t.keyHash),
    unique('setup_keys_key_id_key').on(t.keyId),
    check('setup_keys_slot_check', sql`${t.slot} IN (1, 2)`),
    check('setup_keys_key_hash_check', matches(t.keyHash, '^[0-9a-f]{64}$')),
    check(
      'setup_keys_key_id_check',
      sql`${t.keyId} = substr(encode(sha256(decode(${t.keyHash}, 'hex')), 'hex'), 1, 16)`,
    ),
    uniqueIndex('setup_keys_live_slot_key')
      .on(t.branchId, t.slot)
      .where(sql`${t.revokedAt} IS NULL`),
    index('setup_keys_branch_idx').on(t.branchId, t.createdAt),
  ],
);

/** [C] A floor plan of a branch. */
export const layouts = pgTable(
  'layouts',
  {
    id: uuid('id').primaryKey(),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id),
    name: text('name').notNull(),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    unique('layouts_id_branch_key').on(t.id, t.branchId),
    check('layouts_name_check', cleanText(t.name, 100)),
    check('layouts_name_hygiene_check', nameHygiene(t.name)),
    check('layouts_name_hygiene2_check', nameHygiene2(t.name)),
    check('layouts_version_check', sql`${t.version} >= 1`),
    uniqueIndex('layouts_branch_name_key').on(t.branchId, sql`lower(${t.name})`),
  ],
);

/** [C] Where a seat is drawn on a layout. Saving replaces the rows. */
export const layoutItems = pgTable(
  'layout_items',
  {
    layoutId: uuid('layout_id').notNull(),
    stationId: uuid('station_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    x: integer('x').notNull(),
    y: integer('y').notNull(),
    rotation: integer('rotation').notNull().default(0),
  },
  (t) => [
    primaryKey({ name: 'layout_items_pkey', columns: [t.layoutId, t.stationId] }),
    foreignKey({
      name: 'layout_items_layout_fk',
      columns: [t.layoutId, t.branchId],
      foreignColumns: [layouts.id, layouts.branchId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'layout_items_station_fk',
      columns: [t.stationId, t.branchId],
      foreignColumns: [stations.id, stations.branchId],
    }).onDelete('cascade'),
    check('layout_items_x_check', sql`${t.x} BETWEEN 0 AND 999`),
    check('layout_items_y_check', sql`${t.y} BETWEEN 0 AND 999`),
    check('layout_items_rotation_check', sql`${t.rotation} BETWEEN 0 AND 359`),
    index('layout_items_station_idx').on(t.stationId),
  ],
);

/** [C] PC settings of a branch; no row means the defaults. */
export const branchPcSettings = pgTable(
  'branch_pc_settings',
  {
    branchId: uuid('branch_id')
      .primaryKey()
      .references(() => branches.id),
    guestSignInEnabled: boolean('guest_sign_in_enabled').notNull().default(true),
    offlineTimeoutSeconds: integer('offline_timeout_seconds').notNull().default(180),
    staffCodeHash: text('staff_code_hash'),
    defaultHostGroupId: uuid('default_host_group_id'),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    foreignKey({
      name: 'branch_pc_settings_default_group_fk',
      columns: [t.defaultHostGroupId, t.branchId],
      foreignColumns: [hostGroups.id, hostGroups.branchId],
    }),
    check(
      'branch_pc_settings_offline_timeout_check',
      sql`${t.offlineTimeoutSeconds} BETWEEN 60 AND 600`,
    ),
    check(
      'branch_pc_settings_staff_code_check',
      sql`starts_with(${t.staffCodeHash}, '$argon2id$')`,
    ),
    check('branch_pc_settings_version_check', sql`${t.version} >= 1`),
  ],
);
