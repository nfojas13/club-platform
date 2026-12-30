import { sql } from 'drizzle-orm';
import type { Transaction } from './database.js';
import { endSessionsWhere } from './play-session-end.js';

/** The SQL of the host socket (P2-10). Many PCs per statement: never one query per PC. */

export type HostCheckRow = {
  readonly deviceId: string;
  readonly setupKeyId: string;
  readonly branchId: string;
  readonly status: 'active' | 'blocked' | 'removed';
  readonly keyLive: boolean;
  readonly seated: boolean;
};

export interface HostReport {
  readonly deviceId: string;
  /** Null: the PC sent none, the stored name stays. */
  readonly computerName: string | null;
  readonly ipAddress: string | null;
  readonly clientVersion: string;
}

export const hostRepository = {
  /** What the tokens of the connected PCs point at, as the rows are now. No row: no such PC. */
  async check(
    tx: Transaction,
    pairs: readonly { deviceId: string; setupKeyId: string }[],
  ): Promise<HostCheckRow[]> {
    const res = await tx.db.execute<HostCheckRow>(
      sql`SELECT x."deviceId" AS "deviceId", x."setupKeyId" AS "setupKeyId",
            d.branch_id AS "branchId", d.status AS "status",
            EXISTS (SELECT 1 FROM setup_keys k
              JOIN branches b ON b.id = k.branch_id AND b.status = 'active'
              WHERE k.id = x."setupKeyId" AND k.branch_id = d.branch_id
                AND k.revoked_at IS NULL) AS "keyLive",
            (h.device_id IS NOT NULL) AS "seated"
          FROM jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb)
            AS x("deviceId" uuid, "setupKeyId" uuid)
          JOIN devices d ON d.id = x."deviceId"
          LEFT JOIN hosts h ON h.device_id = d.id`,
    );
    return res.rows;
  },

  /**
   * The PC's row, held until commit: the row a block, a removal and every session start lock too.
   * NO KEY UPDATE lets the key share of an audit entry through.
   */
  async lockDevice(tx: Transaction, deviceId: string): Promise<void> {
    await tx.db.execute(sql`SELECT 1 FROM devices WHERE id = ${deviceId}::uuid FOR NO KEY UPDATE`);
  },

  /**
   * Ends the open session of the PC's seat that another boot id started. Call it with the PC's row
   * locked.
   */
  async endOtherBootSessions(
    tx: Transaction,
    deviceId: string,
    bootId: string,
    newEventId: () => string,
  ): Promise<{ id: string; stationId: string }[]> {
    const seat = await tx.db.execute<{ stationId: string }>(
      sql`SELECT station_id::text AS "stationId" FROM hosts WHERE device_id = ${deviceId}::uuid`,
    );
    const stationId = seat.rows[0]?.stationId;
    if (stationId === undefined) return [];
    const ended = await endSessionsWhere(
      tx,
      sql`station_id = ${stationId}::uuid AND boot_id <> ${bootId}::uuid`,
      'pc_rebooted',
      newEventId,
    );
    return ended.map((id) => ({ id, stationId }));
  },

  /**
   * What the PCs report about themselves, with the server's time. Not a change staff made, so
   * `version` stays. A row that someone else holds is skipped, not waited for: the next heartbeat
   * writes it, and a batch can then never deadlock or stall on one PC.
   */
  async report(tx: Transaction, reports: readonly HostReport[]): Promise<void> {
    await tx.db.execute(
      sql`WITH x AS (
            SELECT * FROM jsonb_to_recordset(${JSON.stringify(reports)}::jsonb)
              AS x("deviceId" uuid, "computerName" text, "ipAddress" inet, "clientVersion" text)
          ), free AS (
            SELECT id FROM devices
            WHERE id IN (SELECT "deviceId" FROM x) AND status = 'active'
            FOR NO KEY UPDATE SKIP LOCKED
          )
          UPDATE devices d SET computer_name = coalesce(x."computerName", d.computer_name),
            ip_address = x."ipAddress", client_version = x."clientVersion",
            last_seen_at = statement_timestamp()
          FROM x
          WHERE d.id = x."deviceId" AND d.id IN (SELECT id FROM free)`,
    );
  },
};
