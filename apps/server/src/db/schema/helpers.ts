import { sql, type SQL } from 'drizzle-orm';
import { customType, type AnyPgColumn } from 'drizzle-orm/pg-core';

/**
 * Drizzle definitions of the tables created by the migrations in `apps/server/migrations`. The
 * migration is the truth that runs; these files give the code its types, and
 * `pnpm db:check` (src/db/schema/compare.ts) fails when the two differ. Change both together.
 *
 * Keys are UUIDv7 made by the server, so no key has a default. Money, when it arrives, is a
 * bigint of minor units. Names of constraints and indexes are explicit and must equal the SQL's.
 */

/** `bytea`. Used for encrypted values only; the driver returns a Buffer. */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

/** The control and bidirectional-control characters that the contract's DisplayName refuses. */
const UNCLEAN = String.raw`[\x01-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]`;

/** Length 1..max and no control characters, as in the migration. */
export function cleanText(column: AnyPgColumn, max: number): SQL {
  return sql`char_length(${column}) BETWEEN 1 AND ${sql.raw(String(max))} AND ${column} !~ ${sql.raw(`'${UNCLEAN}'`)}`;
}

/** `column ~ 'pattern'`. The pattern is written once, here, exactly as in the SQL file. */
export function matches(column: AnyPgColumn, pattern: string): SQL {
  return sql`${column} ~ ${sql.raw(`'${pattern}'`)}`;
}

const SPACES = String.raw`\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000`;

/** No leading or trailing whitespace and no invisible characters (zero-width, separators, BOM, ALM). */
export function nameHygiene(column: AnyPgColumn): SQL {
  const padded = sql.raw(`'^[${SPACES}]|[${SPACES}]$'`);
  const invisible = sql.raw(String.raw`'[\u200b-\u200d\u2028\u2029\ufeff\u061c]'`);
  return sql`${column} !~ ${padded} AND ${column} !~ ${invisible}`;
}

/** Migration 0004: also no soft hyphen, invisible operators, Hangul fillers, variation selectors or tag characters, and no two whitespace characters in a row. */
export function nameHygiene2(column: AnyPgColumn): SQL {
  const invisible = sql.raw(
    String.raw`'[\u00ad\u2060-\u206f\u3164\u115f\u1160\ufe00-\ufe0f\U000e0000-\U000e007f]'`,
  );
  const doubled = sql.raw(String.raw`'[\s\u00a0]{2}'`);
  return sql`${column} !~ ${invisible} AND ${column} !~ ${doubled}`;
}
