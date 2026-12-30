import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './database.js';

/**
 * Ends the open play sessions that match `where` and records each `ended` event with the seat's host
 * group of this moment. `ended_at` is never before `started_at`, so that a clock step cannot refuse
 * it. Returns the ids of the sessions ended.
 */
export async function endSessionsWhere(
  tx: Transaction,
  where: SQL,
  reason: string,
  newEventId: () => string,
): Promise<string[]> {
  const res = await tx.db.execute<{ id: string; branchId: string; stationId: string }>(
    sql`UPDATE sessions
        SET status = 'ended', ended_at = greatest(now(), started_at), end_reason = ${reason},
            version = version + 1
        WHERE ${where} AND status <> 'ended'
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
}
