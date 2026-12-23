import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea, matches } from './helpers.js';
import { branches } from './organization.js';

/** Replayable responses of idempotent operations. Rows are never updated; a purge deletes them. */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseBody: jsonb('response_body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'idempotency_keys_pkey', columns: [t.scope, t.key] }),
    check('idempotency_keys_scope_check', sql`char_length(${t.scope}) BETWEEN 1 AND 512`),
    check('idempotency_keys_key_check', sql`char_length(${t.key}) BETWEEN 1 AND 128`),
    check('idempotency_keys_hash_check', matches(t.requestHash, '^[0-9a-f]{64}$')),
    check('idempotency_keys_body_size_check', sql`octet_length(${t.responseBody}::text) < 262144`),
    check('idempotency_keys_status_check', sql`${t.responseStatus} BETWEEN 100 AND 599`),
    index('idempotency_keys_created_idx').on(t.createdAt),
  ],
);

/** Events written in the transaction of the change; add-only. */
export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuid('id').primaryKey(),
    type: text('type').notNull(),
    schemaVersion: integer('schema_version').notNull().default(1),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: uuid('aggregate_id').notNull(),
    payload: jsonb('payload').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    check('outbox_events_type_check', matches(t.type, '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)*$')),
    check('outbox_events_schema_version_check', sql`${t.schemaVersion} >= 1`),
    check('outbox_events_aggregate_type_check', matches(t.aggregateType, '^[a-z][a-z0-9_]*$')),
    check('outbox_events_payload_check', sql`jsonb_typeof(${t.payload}) = 'object'`),
  ],
);

/** [W] One delivery of an event to one consumer. */
export const outboxDeliveries = pgTable(
  'outbox_deliveries',
  {
    eventId: uuid('event_id')
      .notNull()
      .references(() => outboxEvents.id),
    consumer: text('consumer').notNull(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    // Migration 0006: the lease of the worker that is delivering, the reason of the last failure.
    leaseToken: uuid('lease_token'),
    leasedUntil: timestamp('leased_until', { withTimezone: true }),
    lastError: text('last_error'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    failedAt: timestamp('failed_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ name: 'outbox_deliveries_pkey', columns: [t.eventId, t.consumer] }),
    check('outbox_deliveries_consumer_check', matches(t.consumer, '^[a-z][a-z0-9_.-]{0,63}$')),
    check('outbox_deliveries_status_check', sql`${t.status} IN ('pending', 'delivered', 'failed')`),
    check('outbox_deliveries_attempts_check', sql`${t.attempts} >= 0`),
    check(
      'outbox_deliveries_lease_check',
      sql`(${t.leaseToken} IS NULL) = (${t.leasedUntil} IS NULL)`,
    ),
    check('outbox_deliveries_last_error_check', sql`char_length(${t.lastError}) <= 300`),
    check(
      'outbox_deliveries_lease_state_check',
      sql`${t.status} = 'pending' OR ${t.leaseToken} IS NULL`,
    ),
    check(
      'outbox_deliveries_delivered_check',
      sql`${t.status} <> 'delivered' OR ${t.deliveredAt} IS NOT NULL`,
    ),
    index('outbox_deliveries_due_idx')
      .on(t.consumer, t.nextAttemptAt)
      .where(sql`${t.status} = 'pending'`),
    index('outbox_deliveries_leased_idx')
      .on(t.consumer, t.leasedUntil)
      .where(sql`${t.status} = 'pending' AND ${t.leasedUntil} IS NOT NULL`),
    index('outbox_deliveries_failed_idx')
      .on(t.failedAt.desc(), t.eventId, t.consumer)
      .where(sql`${t.status} = 'failed'`),
  ],
);

/** [C] Settings of the organization (`branchId` null) or of one branch. Secrets are encrypted. */
export const settings = pgTable(
  'settings',
  {
    id: uuid('id').primaryKey(),
    branchId: uuid('branch_id').references(() => branches.id),
    key: text('key').notNull(),
    value: jsonb('value'),
    encryptedValue: bytea('encrypted_value'),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    check(
      'settings_key_check',
      sql`${matches(t.key, '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)*$')} AND char_length(${t.key}) <= 128`,
    ),
    check('settings_one_value_check', sql`(${t.value} IS NULL) <> (${t.encryptedValue} IS NULL)`),
    check(
      'settings_secret_key_v2_check',
      sql`${t.encryptedValue} IS NOT NULL OR regexp_replace(${t.key}, '(secret|password|passwd|passphrase|api_?key|private_?key|access_?key|signing_?key|hmac|credential|token|cookie|otp|pin|jwt|bearer)_(ttl_seconds|ttl|days|seconds|minutes|enabled|count)(\\.|$)', '\\3', 'gi') !~* '(secret|password|passwd|passphrase|api_?key|private_?key|access_?key|signing_?key|hmac|credential|token|cookie|(^|[_.])(otp|pin|jwt|bearer)([_.]|$))'`,
    ),
    check('settings_version_check', sql`${t.version} >= 1`),
    unique('settings_scope_key_key').on(t.branchId, t.key).nullsNotDistinct(),
  ],
);
