import { sql } from 'drizzle-orm';
import { char, check, integer, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { cleanText, matches, nameHygiene, nameHygiene2 } from './helpers.js';

/** [C] The one organization of this deployment (ADR 0015). */
export const organization = pgTable(
  'organization',
  {
    id: uuid('id').primaryKey(),
    name: text('name').notNull(),
    currency: char('currency', { length: 3 }).notNull().default('PHP'),
    timeZone: text('time_zone').notNull().default('Asia/Manila'),
    defaultLocale: text('default_locale').notNull().default('en'),
    version: integer('version').notNull().default(1),
    webIdleSignOutMinutes: integer('web_idle_sign_out_minutes').notNull().default(30),
  },
  (t) => [
    check('organization_name_check', cleanText(t.name, 100)),
    check('organization_name_hygiene_check', nameHygiene(t.name)),
    check('organization_name_hygiene2_check', nameHygiene2(t.name)),
    check('organization_currency_check', matches(t.currency, '^[A-Z]{3}$')),
    check(
      'organization_time_zone_check',
      sql`char_length(${t.timeZone}) BETWEEN 1 AND 64 AND ${matches(t.timeZone, '^[A-Za-z0-9_+/-]+$')}`,
    ),
    check(
      'organization_default_locale_check',
      matches(t.defaultLocale, '^[a-z]{2,3}(-[A-Z]{2})?$'),
    ),
    check('organization_version_check', sql`${t.version} >= 1`),
    check(
      'organization_web_idle_sign_out_check',
      sql`${t.webIdleSignOutMinutes} BETWEEN 5 AND 1440`,
    ),
    // One row: a unique index on a constant.
    uniqueIndex('organization_single_row').on(sql`(true)`),
  ],
);

/** [C] A club location. Never deleted, only archived. */
export const branches = pgTable(
  'branches',
  {
    id: uuid('id').primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    status: text('status').notNull().default('active'),
    version: integer('version').notNull().default(1),
  },
  (t) => [
    check('branches_code_check', matches(t.code, '^[A-Z0-9][A-Z0-9_-]{1,15}$')),
    check('branches_name_check', cleanText(t.name, 100)),
    check('branches_name_hygiene_check', nameHygiene(t.name)),
    check('branches_name_hygiene2_check', nameHygiene2(t.name)),
    check('branches_status_check', sql`${t.status} IN ('active', 'archived')`),
    check('branches_version_check', sql`${t.version} >= 1`),
    uniqueIndex('branches_code_lower_key').on(sql`lower(${t.code})`),
  ],
);
