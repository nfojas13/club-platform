import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './database.js';

/**
 * The SQL of member sign-in at a PC (P2-11). Its failures are `login_attempts` rows of the kind
 * `customer_login`, so they never count against an operator, and operators' never against a member.
 * The password hash leaves here for the check and nowhere else.
 */

export interface MemberCredentials {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  readonly status: 'active' | 'disabled';
  readonly passwordHash: string;
}

export interface MemberAttemptStats {
  readonly now: Date;
  readonly pairFailures: number;
  readonly pairLastFailureAt: Date | null;
  readonly nameFailures: number;
  readonly nameLastFailureAt: Date | null;
  readonly ipFailures: number;
}

type StatsRow = Record<string, unknown> & {
  now: string;
  pair_failures: string | number;
  pair_last: string | null;
  name_failures: string | number;
  name_last: string | null;
  ip_failures: string | number;
};

const date = (value: string | null): Date | null => (value === null ? null : new Date(value));

export const memberLoginRepository = {
  /** The member of this name, ignoring case. Guests have no name. */
  async find(tx: Transaction, username: string): Promise<MemberCredentials | undefined> {
    const res = await tx.db.execute<MemberCredentials & Record<string, unknown>>(
      sql`SELECT id::text AS "id", username AS "username", display_name AS "displayName",
            status AS "status", password_hash AS "passwordHash"
          FROM customers WHERE lower(username) = ${username} AND kind = 'member'`,
    );
    return res.rows[0];
  },

  /**
   * Failures of the (name, PC) pair, of the name over all PCs and of the address, by the database
   * clock. A success of the name at this PC starts the pair's count again.
   */
  async attemptStats(
    tx: Transaction,
    attempt: { identifierHash: string; deviceId: string; ip: string },
    windowSeconds: number,
  ): Promise<MemberAttemptStats> {
    const since = sql`clock_timestamp() - make_interval(secs => ${windowSeconds})`;
    const failed = (where: SQL) =>
      sql`FROM login_attempts
          WHERE kind = 'customer_login' AND NOT succeeded AND ${where}
            AND attempted_at > ${since}`;
    const name = sql`identifier_hash = ${attempt.identifierHash}`;
    const pair = sql`${name} AND device_id = ${attempt.deviceId}::uuid
      AND attempted_at > coalesce((SELECT max(attempted_at) FROM login_attempts
        WHERE kind = 'customer_login' AND succeeded AND identifier_hash = ${attempt.identifierHash}
          AND device_id = ${attempt.deviceId}::uuid AND attempted_at > ${since}), '-infinity')`;
    const res = await tx.db.execute<StatsRow>(
      sql`SELECT clock_timestamp() AS now,
            (SELECT count(*) ${failed(pair)}) AS pair_failures,
            (SELECT max(attempted_at) ${failed(pair)}) AS pair_last,
            (SELECT count(*) ${failed(name)}) AS name_failures,
            (SELECT max(attempted_at) ${failed(name)}) AS name_last,
            (SELECT count(*) ${failed(sql`ip = ${attempt.ip}::inet`)}) AS ip_failures`,
    );
    const row = res.rows[0];
    if (row === undefined) throw new Error('sign-in statistics returned no row');
    return {
      now: new Date(row.now),
      pairFailures: Number(row.pair_failures),
      pairLastFailureAt: date(row.pair_last),
      nameFailures: Number(row.name_failures),
      nameLastFailureAt: date(row.name_last),
      ipFailures: Number(row.ip_failures),
    };
  },

  async recordAttempt(
    tx: Transaction,
    row: { identifierHash: string; deviceId: string; ip: string; succeeded: boolean },
  ): Promise<void> {
    await tx.db.execute(
      sql`INSERT INTO login_attempts (kind, identifier_hash, ip, succeeded, device_id, attempted_at)
          VALUES ('customer_login', ${row.identifierHash}, ${row.ip}::inet, ${row.succeeded},
              ${row.deviceId}::uuid, clock_timestamp())`,
    );
  },

  /** The member's own password: no longer temporary. The caller holds the row FOR UPDATE. */
  async setOwnPassword(tx: Transaction, id: string, passwordHash: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE customers
          SET password_hash = ${passwordHash}, must_change_password = false, version = version + 1
          WHERE id = ${id}::uuid`,
    );
  },
};
