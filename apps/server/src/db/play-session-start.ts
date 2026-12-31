import { sql } from 'drizzle-orm';
import type { Transaction } from './database.js';
import { deviceRepository } from './device-repository.js';
import { hostRepository } from './host-repository.js';
import { endSessionsWhere } from './play-session-end.js';

/**
 * The SQL of starting a play session (P2-11; P2-13 uses the same). The lock order of every start,
 * and of any later move of a session to another station, is: the branch row FOR SHARE, the
 * `devices` row, the station row FOR SHARE, the customer row, then session rows. Blocking, removing and replacing a PC take the
 * same order; disabling a member and resetting a password take the last two.
 */

export interface StartSeat {
  readonly branchId: string;
  readonly deviceStatus: 'active' | 'blocked' | 'removed';
  readonly keyLive: boolean;
  /** Null: the PC has no seat. */
  readonly stationId: string | null;
  readonly stationNumber: number | null;
  readonly retired: boolean;
  readonly inService: boolean;
}

export interface LockedCustomer {
  readonly kind: 'member' | 'guest';
  readonly status: 'active' | 'disabled';
  readonly passwordHash: string | null;
  readonly mustChangePassword: boolean;
  readonly displayName: string;
}

export interface OpenSession {
  readonly id: string;
  readonly branchId: string;
  readonly stationId: string;
  readonly customerId: string;
  readonly status: 'suspended' | 'active' | 'pending';
}

export interface ClientSessionRow {
  readonly serverTime: string;
  readonly sessionId: string | null;
  readonly customerKind: 'member' | 'guest' | null;
  readonly displayName: string | null;
  readonly startedAt: string | null;
}

const utc = (time: string) =>
  sql.raw(`to_char(${time} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

/**
 * Orders the lockers of one member. Row share locks alone are not queued: a steady stream of session
 * starts could keep a disable or a reset waiting for its FOR UPDATE. An advisory lock is queued, so a
 * start that arrives after a waiting writer waits behind it. Taken just before the row lock.
 */
export async function queueForCustomer(
  tx: Transaction,
  customerId: string,
  mode: 'share' | 'update',
): Promise<void> {
  const lock = sql.raw(mode === 'share' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock');
  await tx.db.execute(sql`SELECT ${lock}(hashtextextended(${'customer:' + customerId}, 0))`);
}

export const sessionStartRepository = {
  /**
   * Locks the branch FOR SHARE, the PC's row, then its seat FOR SHARE, and only then reads them, in
   * new statements: what an archive, a block, a removal, a replace or a retirement that we waited
   * for committed is seen. An archived branch leaves no key live.
   */
  async lockSeat(
    tx: Transaction,
    branchId: string,
    deviceId: string,
    setupKeyId: string,
  ): Promise<StartSeat | undefined> {
    await tx.db.execute(sql`SELECT 1 FROM branches WHERE id = ${branchId}::uuid FOR SHARE`);
    await hostRepository.lockDevice(tx, deviceId);
    await tx.db.execute(
      sql`SELECT 1 FROM stations
          WHERE id = (SELECT station_id FROM hosts WHERE device_id = ${deviceId}::uuid)
          FOR SHARE`,
    );
    const row = await deviceRepository.findTokenDevice(tx, deviceId, setupKeyId);
    if (row === undefined) return undefined;
    const state = await tx.db.execute<{ retired: boolean; inService: boolean }>(
      sql`SELECT retired AS "retired", service_state = 'in_service' AS "inService"
          FROM stations WHERE id = ${row.stationId}::uuid`,
    );
    return {
      branchId: row.branchId,
      deviceStatus: row.status,
      keyLive: row.keyLive,
      stationId: row.stationId,
      stationNumber: row.number,
      retired: state.rows[0]?.retired ?? true,
      inService: state.rows[0]?.inService ?? false,
    };
  },

  /**
   * The customer row, `share` for a start and `update` for a start that also writes the row. Under
   * it the status and the password hash are as committed, and stay so until the transaction ends.
   */
  async lockCustomer(
    tx: Transaction,
    customerId: string,
    mode: 'share' | 'update',
  ): Promise<LockedCustomer | undefined> {
    await queueForCustomer(tx, customerId, mode);
    const res = await tx.db.execute<LockedCustomer & Record<string, unknown>>(
      sql`SELECT kind AS "kind", status AS "status", password_hash AS "passwordHash",
            must_change_password AS "mustChangePassword", display_name AS "displayName"
          FROM customers WHERE id = ${customerId}::uuid
          ${mode === 'share' ? sql`FOR SHARE` : sql`FOR UPDATE`}`,
    );
    return res.rows[0];
  },

  /** The open sessions of this seat and of this customer, locked. */
  async lockOpenSessions(
    tx: Transaction,
    stationId: string,
    customerId: string | null,
  ): Promise<OpenSession[]> {
    const res = await tx.db.execute<OpenSession & Record<string, unknown>>(
      sql`SELECT id::text AS "id", branch_id::text AS "branchId", station_id::text AS "stationId",
            customer_id::text AS "customerId", status AS "status"
          FROM sessions
          WHERE status <> 'ended'
            AND (station_id = ${stationId}::uuid OR customer_id = ${customerId}::uuid)
          ORDER BY id FOR UPDATE`,
    );
    return res.rows;
  },

  /** Ends a session that a sign-in of the same member replaces. */
  endReplaced(tx: Transaction, sessionId: string, newEventId: () => string): Promise<string[]> {
    return endSessionsWhere(tx, sql`id = ${sessionId}::uuid`, 'signed_in_elsewhere', newEventId);
  },

  /** Ends the named session only if it is open on this seat. */
  signOut(
    tx: Transaction,
    sessionId: string,
    stationId: string,
    newEventId: () => string,
  ): Promise<string[]> {
    return endSessionsWhere(
      tx,
      sql`id = ${sessionId}::uuid AND station_id = ${stationId}::uuid`,
      'signed_out',
      newEventId,
    );
  },

  /** What keeps a branch from being archived (`BranchUsageRegistry`). */
  async branchHasOpenSession(tx: Transaction, branchId: string): Promise<boolean> {
    const res = await tx.db.execute(
      sql`SELECT 1 FROM sessions WHERE branch_id = ${branchId}::uuid AND status <> 'ended' LIMIT 1`,
    );
    return res.rows.length > 0;
  },

  async insertGuest(
    tx: Transaction,
    guest: { id: string; homeBranchId: string; displayName: string },
  ): Promise<void> {
    await tx.db.execute(
      sql`INSERT INTO customers (id, home_branch_id, kind, display_name)
          VALUES (${guest.id}::uuid, ${guest.homeBranchId}::uuid, 'guest', ${guest.displayName})`,
    );
  },

  /**
   * A session started at the PC, or by staff (`operatorId`), with its `started` event. Times are
   * the database's. The start needs the PC's live socket, so it also writes `last_seen_at`: a
   * silence (P2-12) never reaches back before the session. Call it with the PC's row locked.
   */
  async insertSession(
    tx: Transaction,
    row: {
      id: string;
      eventId: string;
      branchId: string;
      stationId: string;
      customerId: string;
      bootId: string;
      operatorId?: string;
    },
  ): Promise<{ startedAt: string; serverTime: string }> {
    const res = await tx.db.execute<{ startedAt: string; serverTime: string }>(
      sql`INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by,
            started_by_operator_id, boot_id)
          VALUES (${row.id}::uuid, ${row.branchId}::uuid, ${row.stationId}::uuid,
                  ${row.customerId}::uuid, ${row.operatorId === undefined ? 'pc' : 'operator'},
                  ${row.operatorId ?? null}::uuid, ${row.bootId}::uuid)
          RETURNING ${utc('started_at')} AS "startedAt",
                    ${utc('statement_timestamp()')} AS "serverTime"`,
    );
    await tx.db.execute(
      sql`INSERT INTO session_events (id, session_id, branch_id, type, station_id, host_group_id)
          SELECT ${row.eventId}::uuid, ${row.id}::uuid, ${row.branchId}::uuid, 'started',
                 st.id, st.host_group_id
          FROM stations st WHERE st.id = ${row.stationId}::uuid`,
    );
    await tx.db.execute(
      sql`UPDATE devices d SET last_seen_at = statement_timestamp() FROM hosts h
          WHERE h.device_id = d.id AND h.station_id = ${row.stationId}::uuid`,
    );
    return res.rows[0] as { startedAt: string; serverTime: string };
  },

  /** The open session of the PC's seat that this boot id started, with the database's time. */
  async clientSession(
    tx: Transaction,
    deviceId: string,
    bootId: string,
  ): Promise<ClientSessionRow> {
    const res = await tx.db.execute<ClientSessionRow & Record<string, unknown>>(
      sql`SELECT ${utc('statement_timestamp()')} AS "serverTime", s.id::text AS "sessionId",
            c.kind AS "customerKind", c.display_name AS "displayName",
            ${utc('s.started_at')} AS "startedAt"
          FROM (SELECT 1) one
          LEFT JOIN hosts h ON h.device_id = ${deviceId}::uuid
          LEFT JOIN sessions s ON s.station_id = h.station_id AND s.status <> 'ended'
            AND s.boot_id = ${bootId}::uuid
          LEFT JOIN customers c ON c.id = s.customer_id`,
    );
    return res.rows[0] as ClientSessionRow;
  },
};
