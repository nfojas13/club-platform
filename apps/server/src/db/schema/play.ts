import { sql, type SQL } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { cleanText, matches, nameHygiene, nameHygiene2 } from './helpers.js';
import { operators } from './operators.js';
import { branches } from './organization.js';
import { stations } from './places.js';

/* Members and sessions (migrations 0013 and 0014). */

const END_REASONS = sql.raw(
  "'signed_out', 'ended_by_operator', 'operator_restart', 'operator_shutdown', 'connection_lost', 'pc_rebooted', 'signed_in_elsewhere', 'member_disabled', 'password_reset', 'pc_blocked', 'pc_removed', 'recovery_code_used'",
);
const endReason = (column: AnyPgColumn): SQL => sql`${column} IN (${END_REASONS})`;

/** [C] A member or a guest. Never deleted. */
export const customers = pgTable(
  'customers',
  {
    id: uuid('id').primaryKey(),
    homeBranchId: uuid('home_branch_id')
      .notNull()
      .references(() => branches.id),
    kind: text('kind').notNull(),
    username: text('username'),
    displayName: text('display_name').notNull(),
    /** Argon2id in PHC format. */
    passwordHash: text('password_hash'),
    status: text('status').notNull().default('active'),
    mustChangePassword: boolean('must_change_password').notNull().default(false),
    consentAt: timestamp('consent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    check('customers_kind_check', sql`${t.kind} IN ('member', 'guest')`),
    check('customers_status_check', sql`${t.status} IN ('active', 'disabled')`),
    check(
      'customers_kind_fields_check',
      sql`CASE ${t.kind} WHEN 'member' THEN ${t.username} IS NOT NULL AND ${t.passwordHash} IS NOT NULL AND ${t.consentAt} IS NOT NULL ELSE ${t.username} IS NULL AND ${t.passwordHash} IS NULL AND ${t.consentAt} IS NULL AND NOT ${t.mustChangePassword} END`,
    ),
    check('customers_username_check', matches(t.username, '^[A-Za-z0-9._-]{3,64}$')),
    check('customers_display_name_check', cleanText(t.displayName, 100)),
    check('customers_display_name_hygiene_check', nameHygiene(t.displayName)),
    check('customers_display_name_hygiene2_check', nameHygiene2(t.displayName)),
    check('customers_password_hash_check', sql`starts_with(${t.passwordHash}, '$argon2id$')`),
    check('customers_version_check', sql`${t.version} >= 1`),
    uniqueIndex('customers_username_lower_key').on(sql`lower(${t.username})`),
  ],
);

/** [W] Who sat where and when. One open session per customer and per seat; an ended one is final. */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey(),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id),
    stationId: uuid('station_id').notNull(),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id),
    status: text('status').notNull().default('active'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    startedBy: text('started_by').notNull(),
    startedByOperatorId: uuid('started_by_operator_id').references(() => operators.id),
    bootId: uuid('boot_id').notNull(),
    pendingSince: timestamp('pending_since', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    unique('sessions_id_branch_key').on(t.id, t.branchId),
    foreignKey({
      name: 'sessions_station_fk',
      columns: [t.stationId, t.branchId],
      foreignColumns: [stations.id, stations.branchId],
    }),
    check('sessions_status_check', sql`${t.status} IN ('suspended', 'active', 'pending', 'ended')`),
    check('sessions_started_by_check', sql`${t.startedBy} IN ('pc', 'operator')`),
    check(
      'sessions_operator_check',
      sql`(${t.startedBy} = 'operator') = (${t.startedByOperatorId} IS NOT NULL)`,
    ),
    check(
      'sessions_pending_check',
      sql`(${t.status} <> 'pending' OR ${t.pendingSince} IS NOT NULL) AND (${t.status} NOT IN ('active', 'suspended') OR ${t.pendingSince} IS NULL)`,
    ),
    check(
      'sessions_ended_check',
      sql`(${t.status} = 'ended') = (${t.endedAt} IS NOT NULL) AND (${t.endedAt} IS NULL) = (${t.endReason} IS NULL)`,
    ),
    check('sessions_ended_at_check', sql`${t.endedAt} >= ${t.startedAt}`),
    check('sessions_end_reason_check', endReason(t.endReason)),
    check('sessions_version_check', sql`${t.version} >= 1`),
    uniqueIndex('sessions_open_customer_key')
      .on(t.customerId)
      .where(sql`${t.status} <> 'ended'`),
    uniqueIndex('sessions_open_station_key')
      .on(t.stationId)
      .where(sql`${t.status} <> 'ended'`),
    index('sessions_pending_idx')
      .on(t.pendingSince)
      .where(sql`${t.status} = 'pending'`),
    index('sessions_station_idx').on(t.stationId, t.startedAt),
    index('sessions_customer_idx').on(t.customerId, t.startedAt),
  ],
);

/** [F] Every change of a session, with the seat and its host group at that moment. Append-only. */
export const sessionEvents = pgTable(
  'session_events',
  {
    id: uuid('id').primaryKey(),
    sessionId: uuid('session_id').notNull(),
    branchId: uuid('branch_id').notNull(),
    type: text('type').notNull(),
    stationId: uuid('station_id').notNull(),
    // No foreign key: history, and a group no seat uses can still be deleted.
    hostGroupId: uuid('host_group_id'),
    endReason: text('end_reason'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'session_events_session_fk',
      columns: [t.sessionId, t.branchId],
      foreignColumns: [sessions.id, sessions.branchId],
    }),
    foreignKey({
      name: 'session_events_station_fk',
      columns: [t.stationId, t.branchId],
      foreignColumns: [stations.id, stations.branchId],
    }),
    check(
      'session_events_type_check',
      sql`${t.type} IN ('started', 'moved', 'pending', 'resumed', 'ended')`,
    ),
    check(
      'session_events_end_reason_v2_check',
      sql`(${t.type} = 'ended') = (${t.endReason} IS NOT NULL) AND ${endReason(t.endReason)}`,
    ),
    index('session_events_session_idx').on(t.sessionId, t.occurredAt),
    uniqueIndex('session_events_once_key')
      .on(t.sessionId, t.type)
      .where(sql`${t.type} IN ('started', 'ended')`),
  ],
);

/** [W] A command of staff to a seat. One-off commands expire and are never queued. */
export const hostCommands = pgTable(
  'host_commands',
  {
    id: uuid('id').primaryKey(),
    branchId: uuid('branch_id').notNull(),
    stationId: uuid('station_id').notNull(),
    type: text('type').notNull(),
    message: text('message'),
    status: text('status').notNull(),
    requestedBy: uuid('requested_by')
      .notNull()
      .references(() => operators.id),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    resultAt: timestamp('result_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'host_commands_station_fk',
      columns: [t.stationId, t.branchId],
      foreignColumns: [stations.id, stations.branchId],
    }),
    check(
      'host_commands_type_check',
      sql`${t.type} IN ('lock', 'unlock', 'message', 'restart', 'shutdown', 'wake')`,
    ),
    check(
      'host_commands_message_check',
      sql`(${t.type} = 'message') = (${t.message} IS NOT NULL) AND char_length(${t.message}) BETWEEN 1 AND 300 AND ${t.message} !~ ${sql.raw(String.raw`'[\x01-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]'`)}`,
    ),
    check(
      'host_commands_status_check',
      sql`${t.status} IN ('applied', 'sent', 'done', 'expired', 'duplicate', 'failed') AND (${t.type} IN ('lock', 'unlock')) = (${t.status} = 'applied')`,
    ),
    check(
      'host_commands_expires_check',
      sql`(${t.type} IN ('message', 'restart', 'shutdown')) = (${t.expiresAt} IS NOT NULL)`,
    ),
    check(
      'host_commands_result_check',
      sql`(${t.status} IN ('done', 'expired', 'duplicate', 'failed')) = (${t.resultAt} IS NOT NULL)`,
    ),
    index('host_commands_station_idx').on(t.stationId, t.requestedAt),
  ],
);
