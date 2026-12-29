import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { matches } from './helpers.js';
import { branches } from './organization.js';
import { devices } from './places.js';

/**
 * [F] The audit log. Append-only: the application role has SELECT and INSERT only, and triggers
 * (`club_append_only`, migration 0002) refuse UPDATE, DELETE and TRUNCATE for every role.
 */
export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid('id').primaryKey(),
    actorType: text('actor_type').notNull(),
    actorId: uuid('actor_id'),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    app: text('app').notNull(),
    deviceId: uuid('device_id').references(() => devices.id),
    changes: jsonb('changes').notNull().default({}),
    reason: text('reason'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      'audit_log_actor_type_v2_check',
      sql`${t.actorType} IN ('operator', 'customer', 'device', 'system')`,
    ),
    check(
      'audit_log_device_actor_check',
      sql`${t.actorType} <> 'device' OR (${t.deviceId} IS NOT NULL AND ${t.actorId} IS NOT NULL AND ${t.actorId} = ${t.deviceId})`,
    ),
    check('audit_log_action_check', matches(t.action, '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)*$')),
    check('audit_log_entity_type_check', matches(t.entityType, '^[a-z][a-z0-9_]*$')),
    check(
      'audit_log_app_check',
      sql`${t.app} IN ('manager_web', 'manager_mobile', 'client', 'companion', 'server')`,
    ),
    check('audit_log_changes_check', sql`jsonb_typeof(${t.changes}) = 'object'`),
    check('audit_log_changes_keys_v3_check', sql`club_audit_changes_ok_3(${t.changes})`),
    check(
      'audit_log_reason_check',
      sql`${t.reason} IS NULL OR char_length(${t.reason}) BETWEEN 1 AND 500`,
    ),
    index('audit_log_entity_idx').on(t.entityType, t.entityId, t.occurredAt),
    index('audit_log_actor_idx').on(t.actorId, t.occurredAt),
    index('audit_log_branch_idx').on(t.branchId, t.occurredAt),
    index('audit_log_recent_idx').on(t.occurredAt.desc(), t.id.desc()),
  ],
);
