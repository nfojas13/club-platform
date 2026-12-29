import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './database.js';
import { escapeLike } from './operator-admin-repository.js';

/**
 * The SQL of the members API (P2-09). No method reads a password hash. Who may do what is decided
 * elsewhere. Every writer locks the member row first (`lock`), then touches their session.
 */

export type CustomerRow = {
  readonly id: string;
  readonly kind: 'member' | 'guest';
  /** Null for a guest. */
  readonly username: string | null;
  readonly displayName: string;
  readonly status: 'active' | 'disabled';
  readonly mustChangePassword: boolean;
  /** UTC, `YYYY-MM-DDTHH:MM:SS.mmmZ`; null for a guest. */
  readonly consentAt: string | null;
  readonly homeBranchId: string;
  readonly createdAt: string;
  readonly version: number;
};

const ts = (column: string): SQL =>
  sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

const COLUMNS = sql`
  c.id::text AS "id", c.kind AS "kind", c.username AS "username",
  c.display_name AS "displayName", c.status AS "status",
  c.must_change_password AS "mustChangePassword", ${ts('c.consent_at')} AS "consentAt",
  c.home_branch_id::text AS "homeBranchId", ${ts('c.created_at')} AS "createdAt",
  c.version AS "version"`;

export const memberRepository = {
  async find(tx: Transaction, id: string): Promise<CustomerRow | undefined> {
    const res = await tx.db.execute<CustomerRow>(
      sql`SELECT ${COLUMNS} FROM customers c WHERE c.id = ${id}::uuid`,
    );
    return res.rows[0];
  },

  /**
   * The row, locked FOR UPDATE until the transaction ends. It conflicts with the key share lock of a
   * new session, so a sign-in cannot slip in between a disable and its commit. A sign-in must still
   * lock the row FOR SHARE and read `status` before it inserts.
   */
  async lock(tx: Transaction, id: string): Promise<CustomerRow | undefined> {
    const res = await tx.db.execute<CustomerRow>(
      sql`SELECT ${COLUMNS} FROM customers c WHERE c.id = ${id}::uuid FOR UPDATE`,
    );
    return res.rows[0];
  },

  /** Members only, oldest first (UUID v7 ids). */
  async list(
    tx: Transaction,
    query: {
      readonly afterId?: string;
      readonly limit: number;
      readonly status?: string;
      readonly prefix?: string;
    },
  ): Promise<CustomerRow[]> {
    const conditions: SQL[] = [sql`c.kind = 'member'`];
    if (query.afterId !== undefined) conditions.push(sql`c.id > ${query.afterId}::uuid`);
    if (query.status !== undefined) conditions.push(sql`c.status = ${query.status}`);
    if (query.prefix !== undefined) {
      const pattern = `${escapeLike(query.prefix.toLowerCase())}%`;
      conditions.push(
        sql`(lower(c.username) LIKE ${pattern} ESCAPE '\\' OR lower(c.display_name) LIKE ${pattern} ESCAPE '\\')`,
      );
    }
    const res = await tx.db.execute<CustomerRow>(
      sql`SELECT ${COLUMNS} FROM customers c WHERE ${sql.join(conditions, sql` AND `)}
          ORDER BY c.id LIMIT ${query.limit}`,
    );
    return res.rows;
  },

  async usernameTaken(tx: Transaction, username: string): Promise<boolean> {
    const res = await tx.db.execute(
      sql`SELECT 1 FROM customers WHERE lower(username) = lower(${username})`,
    );
    return res.rows.length > 0;
  },

  /** A new member with a temporary password. Consent is recorded now, by the database clock. */
  async insertMember(
    tx: Transaction,
    member: {
      readonly id: string;
      readonly homeBranchId: string;
      readonly username: string;
      readonly displayName: string;
      readonly passwordHash: string;
    },
  ): Promise<void> {
    await tx.db.execute(
      sql`INSERT INTO customers (id, home_branch_id, kind, username, display_name, password_hash,
                                 must_change_password, consent_at)
          VALUES (${member.id}::uuid, ${member.homeBranchId}::uuid, 'member', ${member.username},
                  ${member.displayName}, ${member.passwordHash}, true, now())`,
    );
  },

  async rename(tx: Transaction, id: string, displayName: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE customers SET display_name = ${displayName}, version = version + 1
          WHERE id = ${id}::uuid`,
    );
  },

  async setTemporaryPassword(tx: Transaction, id: string, passwordHash: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE customers
          SET password_hash = ${passwordHash}, must_change_password = true, version = version + 1
          WHERE id = ${id}::uuid`,
    );
  },

  async setStatus(tx: Transaction, id: string, status: 'active' | 'disabled'): Promise<void> {
    await tx.db.execute(
      sql`UPDATE customers SET status = ${status}, version = version + 1 WHERE id = ${id}::uuid`,
    );
  },

  /**
   * Ends the member's open session (there is at most one) and records the `ended` event with the
   * seat's host group of this moment. `ended_at` is never before `started_at`, so that a clock step
   * cannot refuse it. Returns the ids of the sessions ended.
   */
  async endOpenSessions(
    tx: Transaction,
    customerId: string,
    reason: 'member_disabled' | 'password_reset',
    newEventId: () => string,
  ): Promise<string[]> {
    const res = await tx.db.execute<{ id: string; branchId: string; stationId: string }>(
      sql`UPDATE sessions
          SET status = 'ended', ended_at = greatest(now(), started_at), end_reason = ${reason},
              version = version + 1
          WHERE customer_id = ${customerId}::uuid AND status <> 'ended'
          RETURNING id::text AS "id", branch_id::text AS "branchId", station_id::text AS "stationId"`,
    );
    for (const session of res.rows) {
      await tx.db.execute(
        sql`INSERT INTO session_events
              (id, session_id, branch_id, type, station_id, host_group_id, end_reason)
            SELECT ${newEventId()}::uuid, ${session.id}::uuid, ${session.branchId}::uuid, 'ended',
                   st.id, st.host_group_id, ${reason}
            FROM stations st WHERE st.id = ${session.stationId}::uuid`,
      );
    }
    return res.rows.map((s) => s.id);
  },
};
