import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './database.js';

/**
 * The only SQL of the organization and branches API (P1-19). Writers hold the management lock (see
 * `lockManagement`). The currency is written once, by `insert` (first-run setup), and never
 * changed; a branch is never deleted.
 */

export type OrganizationRecord = {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
  readonly timeZone: string;
  readonly defaultLocale: string;
  readonly version: number;
  /** Web idle sign-out (ADR 0021). */
  readonly webIdleSignOutMinutes: number;
};

export type BranchRecord = {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly status: 'active' | 'archived';
  readonly version: number;
};

const BRANCH_COLUMNS = sql`id AS "id", code AS "code", name AS "name", status AS "status", version AS "version"`;

export const organizationRepository = {
  async find(tx: Transaction): Promise<OrganizationRecord | undefined> {
    const res = await tx.db.execute<OrganizationRecord>(
      sql`SELECT id AS "id", name AS "name", currency AS "currency", time_zone AS "timeZone",
                 default_locale AS "defaultLocale", version AS "version",
                 web_idle_sign_out_minutes AS "webIdleSignOutMinutes"
          FROM organization`,
    );
    return res.rows[0];
  },

  /** First-run setup only. A unique index allows one row (ADR 0015). */
  async insert(
    tx: Transaction,
    row: Omit<OrganizationRecord, 'id' | 'version' | 'webIdleSignOutMinutes'>,
  ): Promise<string> {
    const res = await tx.db.execute<{ id: string }>(
      sql`INSERT INTO organization (id, name, currency, time_zone, default_locale)
          VALUES (uuidv7(), ${row.name}, ${row.currency}, ${row.timeZone}, ${row.defaultLocale})
          RETURNING id`,
    );
    const id = res.rows[0]?.id;
    if (id === undefined) throw new Error('The organization was not inserted');
    return id;
  },

  async update(
    tx: Transaction,
    next: Pick<OrganizationRecord, 'name' | 'timeZone' | 'defaultLocale' | 'webIdleSignOutMinutes'>,
  ): Promise<void> {
    await tx.db.execute(
      sql`UPDATE organization SET name = ${next.name}, time_zone = ${next.timeZone},
            default_locale = ${next.defaultLocale},
            web_idle_sign_out_minutes = ${next.webIdleSignOutMinutes}, version = version + 1`,
    );
  },

  /** Exactly as PostgreSQL spells it, so that both the server and the database know the zone. */
  async isDatabaseTimeZone(tx: Transaction, name: string): Promise<boolean> {
    const res = await tx.db.execute(sql`SELECT 1 FROM pg_timezone_names WHERE name = ${name}`);
    return res.rows.length > 0;
  },

  /** Every name PostgreSQL knows, as it spells it. */
  async timeZoneNames(tx: Transaction): Promise<string[]> {
    const res = await tx.db.execute<{ name: string }>(sql`SELECT name FROM pg_timezone_names`);
    return res.rows.map((r) => r.name);
  },

  async findBranch(tx: Transaction, id: string): Promise<BranchRecord | undefined> {
    const res = await tx.db.execute<BranchRecord>(
      sql`SELECT ${BRANCH_COLUMNS} FROM branches WHERE id = ${id}::uuid`,
    );
    return res.rows[0];
  },

  /** Oldest first (UUID v7 ids). `ids` undefined: every branch; an empty list: none. */
  async listBranches(
    tx: Transaction,
    query: {
      readonly ids?: readonly string[];
      readonly status?: string;
      readonly afterId?: string;
      readonly limit: number;
    },
  ): Promise<BranchRecord[]> {
    if (query.ids?.length === 0) return [];
    const conditions: SQL[] = [sql`true`];
    if (query.ids !== undefined) {
      const list = sql.join(
        query.ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      );
      conditions.push(sql`id IN (${list})`);
    }
    if (query.status !== undefined) conditions.push(sql`status = ${query.status}`);
    if (query.afterId !== undefined) conditions.push(sql`id > ${query.afterId}::uuid`);
    const res = await tx.db.execute<BranchRecord>(
      sql`SELECT ${BRANCH_COLUMNS} FROM branches WHERE ${sql.join(conditions, sql` AND `)}
          ORDER BY id LIMIT ${query.limit}`,
    );
    return res.rows;
  },

  /** Archived branches keep their code. */
  async branchCodeTaken(tx: Transaction, code: string): Promise<boolean> {
    const res = await tx.db.execute(sql`SELECT 1 FROM branches WHERE lower(code) = lower(${code})`);
    return res.rows.length > 0;
  },

  async insertBranch(tx: Transaction, code: string, name: string): Promise<string> {
    const res = await tx.db.execute<{ id: string }>(
      sql`INSERT INTO branches (id, code, name) VALUES (uuidv7(), ${code}, ${name}) RETURNING id`,
    );
    const id = res.rows[0]?.id;
    if (id === undefined) throw new Error('The branch was not inserted');
    return id;
  },

  async renameBranch(tx: Transaction, id: string, name: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE branches SET name = ${name}, version = version + 1 WHERE id = ${id}::uuid`,
    );
  },

  /**
   * FOR UPDATE: waits for, and then holds off, everyone who holds the branch FOR SHARE (assignment
   * writes; later, whatever opens a session or a shift).
   */
  async lockBranch(tx: Transaction, id: string): Promise<void> {
    await tx.db.execute(sql`SELECT 1 FROM branches WHERE id = ${id}::uuid FOR UPDATE`);
  },

  async countActiveBranchesExcept(tx: Transaction, id: string): Promise<number> {
    const res = await tx.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM branches WHERE status = 'active' AND id <> ${id}::uuid`,
    );
    return res.rows[0]?.n ?? 0;
  },

  async archiveBranch(tx: Transaction, id: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE branches SET status = 'archived', version = version + 1 WHERE id = ${id}::uuid`,
    );
  },
};
