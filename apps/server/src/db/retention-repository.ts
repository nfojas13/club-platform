import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './database.js';
import { IDEMPOTENCY_RETENTION_HOURS } from './idempotency.js';
import { SESSION_HISTORY_RETENTION_DAYS } from './session-repository.js';

/**
 * What the scheduled purges (P1-36, `src/retention`) need from the database besides
 * `purgeIdempotencyKeys` and `sessionRepository.purgeEnded`. The `has...Overdue` reads answer one
 * question: is there a row that the purge should have removed at least `graceHours` ago? They select
 * no column of the row, so nothing of it can reach a log. Time is the database clock.
 */

/** ADR 0017. The database refuses to go lower (migration 0003). */
export const LOGIN_ATTEMPT_RETENTION_DAYS = 90;

async function exists(tx: Transaction, query: SQL): Promise<boolean> {
  const result = await tx.db.execute<{ found: boolean }>(sql`SELECT EXISTS (${query}) AS found`);
  return result.rows[0]?.found === true;
}

export const retentionRepository = {
  /** Calls `purge_login_attempts` (one statement, no batches). Returns the rows deleted. */
  async purgeLoginAttempts(tx: Transaction): Promise<number> {
    const result = await tx.db.execute<{ n: string }>(
      sql`SELECT purge_login_attempts(make_interval(days => ${LOGIN_ATTEMPT_RETENTION_DAYS}))::text AS n`,
    );
    return Number(result.rows[0]?.n ?? 0);
  },

  hasOverdueIdempotencyKeys(tx: Transaction, graceHours: number): Promise<boolean> {
    return exists(
      tx,
      sql`SELECT 1 FROM idempotency_keys
          WHERE created_at < statement_timestamp()
                - make_interval(hours => ${IDEMPOTENCY_RETENTION_HOURS + graceHours})`,
    );
  },

  hasOverdueLoginAttempts(tx: Transaction, graceHours: number): Promise<boolean> {
    return exists(
      tx,
      sql`SELECT 1 FROM login_attempts
          WHERE attempted_at < statement_timestamp()
                - make_interval(days => ${LOGIN_ATTEMPT_RETENTION_DAYS}, hours => ${graceHours})`,
    );
  },

  /**
   * A session is deleted only after its retired tokens, so an overdue token shows as an overdue
   * session. The expression is the one of `operator_sessions_ended_idx`. The purge's `last_used_at`
   * clause is left out on purpose: a recently used session with an old `revoked_at` is reported.
   */
  hasOverdueSessions(tx: Transaction, graceHours: number): Promise<boolean> {
    return exists(
      tx,
      sql`SELECT 1 FROM operator_sessions
          WHERE least(expires_at, revoked_at) < statement_timestamp()
                - make_interval(days => ${SESSION_HISTORY_RETENTION_DAYS}, hours => ${graceHours})`,
    );
  },
};
