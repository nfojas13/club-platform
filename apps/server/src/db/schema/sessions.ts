import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  inet,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { cleanText, matches, nameHygiene, nameHygiene2 } from './helpers.js';
import { operators } from './operators.js';
import { devices } from './places.js';

/**
 * [W] One row per refresh-token family (ADR 0018). `id` is the JWT `sid` and never changes; a
 * rotation replaces `refreshTokenHash` and files the old one in `operatorSessionRetiredTokens`.
 */
export const operatorSessions = pgTable(
  'operator_sessions',
  {
    id: uuid('id').primaryKey(),
    operatorId: uuid('operator_id')
      .notNull()
      .references(() => operators.id),
    app: text('app').notNull(),
    deviceLabel: text('device_label'),
    refreshTokenHash: text('refresh_token_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).notNull(),
    // Web idle sign-out (ADR 0021): sign-in and the activity signal only, never a refresh.
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedReason: text('revoked_reason'),
    passwordChangeFailures: integer('password_change_failures').notNull().default(0),
  },
  (t) => [
    check('operator_sessions_app_check', sql`${t.app} IN ('manager_web', 'manager_mobile')`),
    check(
      'operator_sessions_device_label_check',
      sql`${t.deviceLabel} IS NULL OR (${cleanText(t.deviceLabel, 100)})`,
    ),
    check(
      'operator_sessions_device_label_hygiene_check',
      sql`${t.deviceLabel} IS NULL OR (${nameHygiene(t.deviceLabel)})`,
    ),
    check(
      'operator_sessions_device_label_hygiene2_check',
      sql`${t.deviceLabel} IS NULL OR (${nameHygiene2(t.deviceLabel)})`,
    ),
    check('operator_sessions_token_hash_check', matches(t.refreshTokenHash, '^[0-9a-f]{64}$')),
    check(
      'operator_sessions_times_check',
      sql`${t.lastUsedAt} >= ${t.createdAt} AND ${t.absoluteExpiresAt} > ${t.createdAt} AND ${t.expiresAt} <= ${t.absoluteExpiresAt}`,
    ),
    check(
      'operator_sessions_revoked_check',
      sql`(${t.revokedAt} IS NULL) = (${t.revokedReason} IS NULL)`,
    ),
    check(
      'operator_sessions_revoked_reason_check',
      sql`${t.revokedReason} IS NULL OR ${matches(t.revokedReason, '^[a-z][a-z_]*$')}`,
    ),
    check('operator_sessions_failures_check', sql`${t.passwordChangeFailures} >= 0`),
    unique('operator_sessions_token_hash_key').on(t.refreshTokenHash),
    index('operator_sessions_operator_active_idx')
      .on(t.operatorId)
      .where(sql`${t.revokedAt} IS NULL`),
    // The order of purge_session_history (migration 0010): when the session ended.
    index('operator_sessions_ended_idx').on(sql`least(${t.expiresAt}, ${t.revokedAt})`),
  ],
);

/** Refresh tokens replaced by a rotation. Presenting one of them is reuse: the family is revoked. */
export const operatorSessionRetiredTokens = pgTable(
  'operator_session_retired_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => operatorSessions.id, { onDelete: 'cascade' }),
    retiredAt: timestamp('retired_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('operator_session_retired_tokens_hash_check', matches(t.tokenHash, '^[0-9a-f]{64}$')),
    index('operator_session_retired_tokens_session_idx').on(t.sessionId),
  ],
);

/** [W] Counters for login throttling: only the keyed hash of the name is stored. */
export const loginAttempts = pgTable(
  'login_attempts',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    kind: text('kind').notNull().default('login'),
    identifierHash: text('identifier_hash').notNull(),
    ip: inet('ip').notNull(),
    succeeded: boolean('succeeded').notNull(),
    attemptedAt: timestamp('attempted_at', { withTimezone: true }).notNull().defaultNow(),
    /** The PC a member's password or the staff code was typed at (migration 0013). */
    deviceId: uuid('device_id').references(() => devices.id),
  },
  (t) => [
    check(
      'login_attempts_kind_check',
      sql`${t.kind} IN ('login', 'password_change', 'customer_login', 'staff_unlock')`,
    ),
    check(
      'login_attempts_device_check',
      sql`(${t.deviceId} IS NOT NULL) = (${t.kind} IN ('customer_login', 'staff_unlock'))`,
    ),
    check('login_attempts_identifier_check', matches(t.identifierHash, '^[0-9a-f]{64}$')),
    index('login_attempts_identifier_idx').on(t.identifierHash, t.attemptedAt),
    index('login_attempts_ip_idx').on(t.ip, t.attemptedAt),
  ],
);
