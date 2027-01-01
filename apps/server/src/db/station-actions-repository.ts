import { sql } from 'drizzle-orm';
import type { Transaction } from './database.js';
import { hostRepository } from './host-repository.js';
import { endSessionsWhere } from './play-session-end.js';

/** The SQL of what staff do to a seat (P2-13). Every time comes from PostgreSQL. */

/** A seat as staff act on it, read under the locks of `lockSeat`. */
export interface StaffSeat {
  readonly stationNumber: number;
  readonly retired: boolean;
  readonly inService: boolean;
  readonly branchActive: boolean;
  /** The PC that was locked. Null: the seat had none. */
  readonly deviceId: string | null;
  /** The seat still has that PC. */
  readonly samePc: boolean;
  readonly deviceStatus: 'active' | 'blocked' | 'removed' | null;
}

export type WakeSeat = {
  readonly retired: boolean;
  readonly branchActive: boolean;
  readonly deviceId: string | null;
  readonly macAddress: string | null;
};

export type StaffSessionRow = {
  readonly id: string;
  readonly branchId: string;
  readonly stationId: string;
  readonly customerId: string;
  readonly customerKind: 'member' | 'guest';
  readonly displayName: string;
  readonly status: 'suspended' | 'active' | 'pending' | 'ended';
  readonly startedAt: string;
  readonly startedBy: 'pc' | 'operator';
  readonly pendingSince: string | null;
  readonly endedAt: string | null;
  readonly endReason: string | null;
  readonly version: number;
};

export type CommandType = 'lock' | 'unlock' | 'message' | 'restart' | 'shutdown' | 'wake';

const utc = (time: string) =>
  sql.raw(`to_char(${time} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

export const stationActionsRepository = {
  /**
   * The order of every session start (see `play-session-start.ts`): the branch FOR SHARE, the row
   * of the seat's PC, the seat FOR SHARE. Then, in a new statement, the seat as committed.
   * Undefined: no such seat in this branch.
   */
  async lockSeat(
    tx: Transaction,
    branchId: string,
    stationId: string,
  ): Promise<StaffSeat | undefined> {
    await tx.db.execute(sql`SELECT 1 FROM branches WHERE id = ${branchId}::uuid FOR SHARE`);
    const deviceId = await this.deviceOfStation(tx, stationId);
    if (deviceId !== null) await hostRepository.lockDevice(tx, deviceId);
    await tx.db.execute(
      sql`SELECT 1 FROM stations WHERE id = ${stationId}::uuid AND branch_id = ${branchId}::uuid
          FOR SHARE`,
    );
    const res = await tx.db.execute<
      Omit<StaffSeat, 'deviceId' | 'samePc'> & { now: string | null }
    >(
      sql`SELECT st.number AS "stationNumber", st.retired AS "retired",
            st.service_state = 'in_service' AS "inService", b.status = 'active' AS "branchActive",
            h.device_id::text AS "now", d.status AS "deviceStatus"
          FROM stations st
          JOIN branches b ON b.id = st.branch_id
          LEFT JOIN hosts h ON h.station_id = st.id
          LEFT JOIN devices d ON d.id = h.device_id
          WHERE st.id = ${stationId}::uuid AND st.branch_id = ${branchId}::uuid`,
    );
    const row = res.rows[0];
    if (row === undefined) return undefined;
    const { now, ...seat } = row;
    return { ...seat, deviceId, samePc: deviceId !== null && now === deviceId };
  },

  async deviceOfStation(tx: Transaction, stationId: string): Promise<string | null> {
    const res = await tx.db.execute<{ deviceId: string }>(
      sql`SELECT device_id::text AS "deviceId" FROM hosts WHERE station_id = ${stationId}::uuid`,
    );
    return res.rows[0]?.deviceId ?? null;
  },

  /**
   * A seat as a wake sees it, in one statement and without locks: it changes nothing on the seat.
   * Undefined: no such seat in this branch.
   */
  async findWakeSeat(
    tx: Transaction,
    branchId: string,
    stationId: string,
  ): Promise<WakeSeat | undefined> {
    const res = await tx.db.execute<WakeSeat>(
      sql`SELECT st.retired AS "retired", b.status = 'active' AS "branchActive",
            d.id::text AS "deviceId", d.mac_address::text AS "macAddress"
          FROM stations st
          JOIN branches b ON b.id = st.branch_id
          LEFT JOIN hosts h ON h.station_id = st.id
          LEFT JOIN devices d ON d.id = h.device_id
          WHERE st.id = ${stationId}::uuid AND st.branch_id = ${branchId}::uuid`,
    );
    return res.rows[0];
  },

  async branchOfSession(tx: Transaction, id: string): Promise<string | undefined> {
    const res = await tx.db.execute<{ branchId: string }>(
      sql`SELECT branch_id::text AS "branchId" FROM sessions WHERE id = ${id}::uuid`,
    );
    return res.rows[0]?.branchId;
  },

  /** `lock` holds the session row until commit; it is then read as committed. */
  async findSession(
    tx: Transaction,
    branchId: string,
    id: string,
    lock = false,
  ): Promise<StaffSessionRow | undefined> {
    if (lock) await tx.db.execute(sql`SELECT 1 FROM sessions WHERE id = ${id}::uuid FOR UPDATE`);
    const res = await tx.db.execute<StaffSessionRow>(
      sql`SELECT s.id::text AS "id", s.branch_id::text AS "branchId",
            s.station_id::text AS "stationId", c.id::text AS "customerId", c.kind AS "customerKind",
            c.display_name AS "displayName", s.status AS "status",
            ${utc('s.started_at')} AS "startedAt", s.started_by AS "startedBy",
            ${utc('s.pending_since')} AS "pendingSince", ${utc('s.ended_at')} AS "endedAt",
            s.end_reason AS "endReason", s.version AS "version"
          FROM sessions s JOIN customers c ON c.id = s.customer_id
          WHERE s.id = ${id}::uuid AND s.branch_id = ${branchId}::uuid`,
    );
    return res.rows[0];
  },

  /** Ends what is open on the seat, or only the named session. Returns the ids ended. */
  endOnSeat(
    tx: Transaction,
    stationId: string,
    reason: 'ended_by_operator' | 'operator_restart' | 'operator_shutdown',
    newEventId: () => string,
    sessionId?: string,
  ): Promise<string[]> {
    const only = sessionId === undefined ? sql`` : sql`AND id = ${sessionId}::uuid`;
    return endSessionsWhere(tx, sql`station_id = ${stationId}::uuid ${only}`, reason, newEventId);
  },

  /**
   * For a change of the seat alone: the branch FOR SHARE, then the seat held against every session
   * start and other change of it. NO KEY UPDATE lets the key share of a session event through, so
   * that ending a session never deadlocks with it. Undefined: no such seat in this branch.
   */
  async lockStationForChange(
    tx: Transaction,
    branchId: string,
    stationId: string,
  ): Promise<{ retired: boolean; branchActive: boolean } | undefined> {
    const branch = await tx.db.execute<{ active: boolean }>(
      sql`SELECT status = 'active' AS "active" FROM branches WHERE id = ${branchId}::uuid
          FOR SHARE`,
    );
    const res = await tx.db.execute<{ retired: boolean }>(
      sql`SELECT retired AS "retired" FROM stations
          WHERE id = ${stationId}::uuid AND branch_id = ${branchId}::uuid FOR NO KEY UPDATE`,
    );
    const station = res.rows[0];
    return station && { ...station, branchActive: branch.rows[0]?.active === true };
  },

  async setStaffLocked(tx: Transaction, stationId: string, locked: boolean): Promise<void> {
    await tx.db.execute(
      sql`UPDATE stations SET staff_locked = ${locked}, version = version + 1
          WHERE id = ${stationId}::uuid AND staff_locked <> ${locked}`,
    );
  },

  async setServiceState(
    tx: Transaction,
    stationId: string,
    serviceState: 'in_service' | 'maintenance',
  ): Promise<void> {
    await tx.db.execute(
      sql`UPDATE stations SET service_state = ${serviceState}, version = version + 1
          WHERE id = ${stationId}::uuid`,
    );
  },

  /**
   * `lifeSeconds` null: the command does not expire (lock and unlock). The life runs from the start
   * of the transaction, as `requested_at` does, so `remainingMs` is what the waits for the locks
   * have left of it: it and `expiresAt` are of one clock.
   */
  async insertCommand(
    tx: Transaction,
    row: {
      id: string;
      branchId: string;
      stationId: string;
      type: CommandType;
      message: string | null;
      status: 'applied' | 'sent';
      requestedBy: string;
      lifeSeconds: number | null;
    },
  ): Promise<{ expiresAt: string | null; remainingMs: number | null }> {
    const res = await tx.db.execute<{ expiresAt: string | null; remainingMs: number | null }>(
      sql`INSERT INTO host_commands
            (id, branch_id, station_id, type, message, status, requested_by, expires_at)
          VALUES (${row.id}::uuid, ${row.branchId}::uuid, ${row.stationId}::uuid, ${row.type},
                  ${row.message}, ${row.status}, ${row.requestedBy}::uuid,
                  now() + make_interval(secs => ${row.lifeSeconds}::int))
          RETURNING ${utc('expires_at')} AS "expiresAt",
            (extract(epoch FROM expires_at - clock_timestamp()) * 1000)::float8 AS "remainingMs"`,
    );
    return res.rows[0] as { expiresAt: string | null; remainingMs: number | null };
  },

  async commandStatus(tx: Transaction, commandId: string): Promise<string | undefined> {
    const res = await tx.db.execute<{ status: string }>(
      sql`SELECT status FROM host_commands WHERE id = ${commandId}::uuid`,
    );
    return res.rows[0]?.status;
  },

  /**
   * What became of a sent command, written once. With `deviceId`, only a command of that PC's own
   * seat.
   */
  async recordResult(
    tx: Transaction,
    commandId: string,
    outcome: 'done' | 'expired' | 'duplicate' | 'failed',
    deviceId?: string,
  ): Promise<void> {
    const own =
      deviceId === undefined
        ? sql``
        : sql`AND station_id = (SELECT station_id FROM hosts WHERE device_id = ${deviceId}::uuid)`;
    await tx.db.execute(
      sql`UPDATE host_commands SET status = ${outcome}, result_at = statement_timestamp()
          WHERE id = ${commandId}::uuid AND status = 'sent' ${own}`,
    );
  },
};
