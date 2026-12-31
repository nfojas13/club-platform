import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './database.js';
import { DEFAULT_PC_SETTINGS } from './pc-settings-repository.js';
import { endSessionsWhere } from './play-session-end.js';

/**
 * The SQL of lost connections (P2-12, ADR 0024). "Silent" is the database time since the PC's last
 * heartbeat (`devices.last_seen_at`), or since the session started for a PC never heard. Every
 * change of a session is conditional, so that running anything twice changes nothing. Many
 * sessions per statement: never one query per PC to find them.
 */

/** An open session of a seat whose PC has been silent for some time. */
export type SilentSession = {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly branchId: string;
  readonly stationId: string;
  readonly bootId: string;
  readonly silentMs: number;
  /** The branch's offline timeout. */
  readonly offlineTimeoutMs: number;
};

const SILENT_MS = sql`(extract(epoch FROM statement_timestamp()
  - coalesce(d.last_seen_at, s.started_at)) * 1000)::float8`;

const ids = (values: readonly string[]): SQL =>
  sql.join(
    values.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

export const lostSessionRepository = {
  /** The sessions in this status whose PC has been silent for at least this long. */
  async silent(
    tx: Transaction,
    status: 'active' | 'pending',
    atLeastMs: number | 'offline_timeout',
    deviceIds?: readonly string[],
  ): Promise<SilentSession[]> {
    const timeout = sql`coalesce(p.offline_timeout_seconds,
      ${DEFAULT_PC_SETTINGS.offlineTimeoutSeconds}::int) * 1000`;
    const threshold = atLeastMs === 'offline_timeout' ? timeout : sql`${atLeastMs}::int`;
    const only = deviceIds === undefined ? sql`` : sql`AND d.id IN (${ids(deviceIds)})`;
    const res = await tx.db.execute<SilentSession>(
      sql`SELECT s.id::text AS "sessionId", d.id::text AS "deviceId",
            s.branch_id::text AS "branchId", s.station_id::text AS "stationId",
            s.boot_id::text AS "bootId", ${SILENT_MS} AS "silentMs",
            ${timeout} AS "offlineTimeoutMs"
          FROM sessions s
          JOIN hosts h ON h.station_id = s.station_id
          JOIN devices d ON d.id = h.device_id
          LEFT JOIN branch_pc_settings p ON p.branch_id = s.branch_id
          WHERE s.status = ${status} AND ${SILENT_MS} >= ${threshold} ${only}
          ORDER BY d.id`,
    );
    return res.rows;
  },

  /**
   * Locks the branches FOR SHARE and then the PCs' rows, the order of a session start. A PC whose
   * row someone holds (a sign-in, an admission, a block) is left for the next round, so that one
   * PC never stalls the others. Returns the PCs that are locked now.
   */
  async lockDevices(
    tx: Transaction,
    branchIds: readonly string[],
    deviceIds: readonly string[],
  ): Promise<string[]> {
    await tx.db.execute(
      sql`SELECT 1 FROM branches WHERE id IN (${ids(branchIds)}) ORDER BY id FOR SHARE`,
    );
    const res = await tx.db.execute<{ id: string }>(
      sql`SELECT id::text AS "id" FROM devices WHERE id IN (${ids(deviceIds)})
          ORDER BY id FOR NO KEY UPDATE SKIP LOCKED`,
    );
    return res.rows.map((row) => row.id);
  },

  /** The database's clock now, after any wait for a lock. */
  async clock(tx: Transaction): Promise<number> {
    const res = await tx.db.execute<{ ms: number }>(
      sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS "ms"`,
    );
    return (res.rows[0] as { ms: number }).ms;
  },

  /**
   * Active to pending, with one `pending` event each, in one statement. Returns the ids changed.
   */
  async markPending(
    tx: Transaction,
    sessions: readonly { sessionId: string; eventId: string }[],
  ): Promise<string[]> {
    const res = await tx.db.execute<{ id: string }>(
      sql`WITH x AS (
            SELECT * FROM jsonb_to_recordset(${JSON.stringify(sessions)}::jsonb)
              AS x("sessionId" uuid, "eventId" uuid)
          ), changed AS (
            UPDATE sessions s SET status = 'pending', pending_since = statement_timestamp(),
              version = version + 1
            FROM x WHERE s.id = x."sessionId" AND s.status = 'active'
            RETURNING s.id, s.branch_id, s.station_id, x."eventId"
          )
          INSERT INTO session_events (id, session_id, branch_id, type, station_id, host_group_id)
          SELECT c."eventId", c.id, c.branch_id, 'pending', st.id, st.host_group_id
          FROM changed c JOIN stations st ON st.id = c.station_id
          RETURNING session_id::text AS "id"`,
    );
    return res.rows.map((row) => row.id);
  },

  /** Ends those still pending (`connection_lost`). Returns the ids ended. */
  endPending(
    tx: Transaction,
    sessionIds: readonly string[],
    newEventId: () => string,
  ): Promise<string[]> {
    return endSessionsWhere(
      tx,
      sql`id IN (${ids(sessionIds)}) AND status = 'pending'`,
      'connection_lost',
      newEventId,
    );
  },

  /**
   * The open session of the PC's seat that this boot id started, with how long the PC has been
   * silent. Call it with the PC's row locked.
   */
  async ofBoot(
    tx: Transaction,
    deviceId: string,
    bootId: string,
  ): Promise<
    { sessionId: string; stationId: string; status: string; silentMs: number } | undefined
  > {
    const res = await tx.db.execute<{
      sessionId: string;
      stationId: string;
      status: string;
      silentMs: number;
    }>(
      sql`SELECT s.id::text AS "sessionId", s.station_id::text AS "stationId", s.status AS "status",
            ${SILENT_MS} AS "silentMs"
          FROM hosts h
          JOIN devices d ON d.id = h.device_id
          JOIN sessions s ON s.station_id = h.station_id AND s.status <> 'ended'
          WHERE h.device_id = ${deviceId}::uuid AND s.boot_id = ${bootId}::uuid`,
    );
    return res.rows[0];
  },

  /** Ends the session if it is still open (`connection_lost`). */
  async endLost(tx: Transaction, sessionId: string, newEventId: () => string): Promise<boolean> {
    const ended = await endSessionsWhere(
      tx,
      sql`id = ${sessionId}::uuid`,
      'connection_lost',
      newEventId,
    );
    return ended.length > 0;
  },

  /**
   * Pending back to active, only while it is still pending and of this boot id, with its
   * `resumed` event. Returns false when nothing changed.
   */
  async resume(
    tx: Transaction,
    sessionId: string,
    bootId: string,
    eventId: string,
  ): Promise<boolean> {
    const res = await tx.db.execute(
      sql`WITH changed AS (
            UPDATE sessions SET status = 'active', pending_since = NULL, version = version + 1
            WHERE id = ${sessionId}::uuid AND status = 'pending' AND boot_id = ${bootId}::uuid
            RETURNING id, branch_id, station_id
          )
          INSERT INTO session_events (id, session_id, branch_id, type, station_id, host_group_id)
          SELECT ${eventId}::uuid, c.id, c.branch_id, 'resumed', st.id, st.host_group_id
          FROM changed c JOIN stations st ON st.id = c.station_id
          RETURNING 1`,
    );
    return res.rows.length > 0;
  },

  /** The PC was heard now. Call it with the PC's row locked. */
  async heard(tx: Transaction, deviceId: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE devices SET last_seen_at = statement_timestamp() WHERE id = ${deviceId}::uuid`,
    );
  },

  /**
   * Whether this session of the seat, started under this boot id, had ended for another reason
   * than a sign-out.
   */
  async endedOnSeat(
    tx: Transaction,
    sessionId: string,
    stationId: string,
    bootId: string,
  ): Promise<boolean> {
    const res = await tx.db.execute(
      sql`SELECT 1 FROM sessions WHERE id = ${sessionId}::uuid AND station_id = ${stationId}::uuid
            AND boot_id = ${bootId}::uuid AND status = 'ended' AND end_reason <> 'signed_out'`,
    );
    return res.rows.length > 0;
  },

  /** Ends the named session if it is the open one of this seat (`recovery_code_used`). */
  async endByRecovery(
    tx: Transaction,
    sessionId: string,
    stationId: string,
    newEventId: () => string,
  ): Promise<boolean> {
    const ended = await endSessionsWhere(
      tx,
      sql`id = ${sessionId}::uuid AND station_id = ${stationId}::uuid`,
      'recovery_code_used',
      newEventId,
    );
    return ended.length > 0;
  },
};
