import { sql } from 'drizzle-orm';
import type { Transaction } from './database.js';

/**
 * SQL of the demo seed (`src/setup/seed.ts`). A marker is a row of `settings` that remembers that
 * the seed has made an item, so that a later run does not make it again after a person renamed or
 * deleted it.
 */

const idOf = async (tx: Transaction, query: ReturnType<typeof sql>): Promise<string | undefined> =>
  (await tx.db.execute<{ id: string }>(query)).rows[0]?.id;

export const seedRepository = {
  marker(tx: Transaction, key: string): Promise<string | undefined> {
    return idOf(
      tx,
      sql`SELECT value->>'id' AS id FROM settings WHERE branch_id IS NULL AND key = ${key}`,
    );
  },

  async addMarker(tx: Transaction, key: string, id: string): Promise<void> {
    await tx.db.execute(
      sql`INSERT INTO settings (id, key, value)
          VALUES (uuidv7(), ${key}, jsonb_build_object('id', ${id}::text))`,
    );
  },

  branchIdByCode(tx: Transaction, code: string): Promise<string | undefined> {
    return idOf(tx, sql`SELECT id::text AS id FROM branches WHERE lower(code) = lower(${code})`);
  },

  setIdByName(tx: Transaction, name: string): Promise<string | undefined> {
    return idOf(
      tx,
      sql`SELECT id::text AS id FROM permission_sets WHERE lower(name) = lower(${name})`,
    );
  },

  operatorIdByUsername(tx: Transaction, username: string): Promise<string | undefined> {
    return idOf(
      tx,
      sql`SELECT id::text AS id FROM operators WHERE lower(username) = lower(${username})`,
    );
  },
};
