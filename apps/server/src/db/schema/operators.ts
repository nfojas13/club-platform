import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { cleanText, matches, nameHygiene, nameHygiene2 } from './helpers.js';
import { branches } from './organization.js';

/** [C] A person who signs in to the manager apps. */
export const operators = pgTable(
  'operators',
  {
    id: uuid('id').primaryKey(),
    username: text('username').notNull(),
    displayName: text('display_name').notNull(),
    /** Argon2id in PHC format. */
    passwordHash: text('password_hash').notNull(),
    pinHash: text('pin_hash'),
    status: text('status').notNull().default('active'),
    mustChangePassword: boolean('must_change_password').notNull().default(true),
    mustChangeBy: timestamp('must_change_by', { withTimezone: true }),
    authVersion: integer('auth_version').notNull().default(1),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    check('operators_username_check', matches(t.username, '^[A-Za-z0-9._-]{3,64}$')),
    check('operators_display_name_check', cleanText(t.displayName, 100)),
    check('operators_display_name_hygiene_check', nameHygiene(t.displayName)),
    check('operators_display_name_hygiene2_check', nameHygiene2(t.displayName)),
    check('operators_password_hash_check', sql`starts_with(${t.passwordHash}, '$argon2id$')`),
    check(
      'operators_pin_hash_check',
      sql`${t.pinHash} IS NULL OR starts_with(${t.pinHash}, '$argon2id$')`,
    ),
    check('operators_status_check', sql`${t.status} IN ('active', 'disabled')`),
    check(
      'operators_must_change_by_check',
      sql`${t.mustChangeBy} IS NULL OR ${t.mustChangePassword}`,
    ),
    check('operators_auth_version_check', sql`${t.authVersion} >= 1`),
    check('operators_version_check', sql`${t.version} >= 1`),
    uniqueIndex('operators_username_lower_key').on(sql`lower(${t.username})`),
  ],
);

/** [C] A named group of permissions. The `owner` set is a system row whose items are computed. */
export const permissionSets = pgTable(
  'permission_sets',
  {
    id: uuid('id').primaryKey(),
    name: text('name').notNull(),
    systemKey: text('system_key'),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    check('permission_sets_name_check', cleanText(t.name, 100)),
    check('permission_sets_name_hygiene_check', nameHygiene(t.name)),
    check('permission_sets_name_hygiene2_check', nameHygiene2(t.name)),
    check(
      'permission_sets_system_key_check',
      sql`${t.systemKey} IS NULL OR ${matches(t.systemKey, '^[a-z][a-z_]*$')}`,
    ),
    check(
      'permission_sets_system_key_known_check',
      sql`${t.systemKey} IS NULL OR ${t.systemKey} IN ('owner')`,
    ),
    check('permission_sets_version_check', sql`${t.version} >= 1`),
    unique('permission_sets_system_key_key').on(t.systemKey),
    uniqueIndex('permission_sets_name_lower_key').on(sql`lower(${t.name})`),
  ],
);

/** [C] One permission key of a set. Keys come from `@club/contracts`; the server validates them. */
export const permissionSetItems = pgTable(
  'permission_set_items',
  {
    permissionSetId: uuid('permission_set_id')
      .notNull()
      .references(() => permissionSets.id, { onDelete: 'cascade' }),
    permissionKey: text('permission_key').notNull(),
  },
  (t) => [
    primaryKey({
      name: 'permission_set_items_pkey',
      columns: [t.permissionSetId, t.permissionKey],
    }),
    check(
      'permission_set_items_key_check',
      matches(t.permissionKey, '^[a-z][a-z0-9_]*\\.[a-z][a-z0-9_]*$'),
    ),
  ],
);

/** [C] An operator holds a set for one branch, or for all branches when `branchId` is null. */
export const operatorAssignments = pgTable(
  'operator_assignments',
  {
    id: uuid('id').primaryKey(),
    operatorId: uuid('operator_id')
      .notNull()
      .references(() => operators.id),
    permissionSetId: uuid('permission_set_id')
      .notNull()
      .references(() => permissionSets.id),
    branchId: uuid('branch_id').references(() => branches.id),
  },
  (t) => [
    unique('operator_assignments_unique')
      .on(t.operatorId, t.permissionSetId, t.branchId)
      .nullsNotDistinct(),
    index('operator_assignments_set_idx').on(t.permissionSetId),
    index('operator_assignments_branch_idx')
      .on(t.branchId)
      .where(sql`${t.branchId} IS NOT NULL`),
  ],
);
