import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './database.js';
import { DEFAULT_PC_SETTINGS } from './pc-settings-repository.js';
import { endSessionsWhere } from './play-session-end.js';

/** The SQL of the host socket (P2-10). Many PCs per statement: never one query per PC. */

export type HostCheckRow = {
  readonly deviceId: string;
  readonly setupKeyId: string;
  readonly branchId: string;
  readonly status: 'active' | 'blocked' | 'removed';
  readonly keyLive: boolean;
  readonly seated: boolean;
  /** The seat as it is now (P2-39); absent for a PC without one. */
  readonly seat?: HostSeat | null;
};

/** What a PC is told about its seat. Times are the database's. */
export interface HostSeat {
  readonly serverTime: string;
  readonly stationId: string;
  readonly stationNumber: number;
  readonly stationName: string;
  readonly lockMode: 'follow_image' | 'lock_on' | 'lock_off';
  readonly trialReleaseMinutes?: number;
  readonly guestSignInEnabled: boolean;
  readonly offlineTimeoutSeconds: number;
  readonly staffLocked: boolean;
  readonly maintenance: boolean;
  /** The open session of the seat, whatever boot id started it: check it before it is sent. */
  readonly session?: {
    readonly sessionId: string;
    readonly bootId: string;
    readonly customerKind: 'member' | 'guest';
    readonly displayName: string;
    readonly startedAt: string;
  };
}

/** A time as the contract writes it: UTC, ending in Z. */
const utc = (time: SQL): SQL =>
  sql`to_char(${time} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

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
            (h.device_id IS NOT NULL) AS "seated",
            CASE WHEN h.device_id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
              'serverTime', ${utc(sql`statement_timestamp()`)},
              'stationId', st.id, 'stationNumber', st.number, 'stationName', st.name,
              'lockMode', st.lock_mode, 'trialReleaseMinutes', st.trial_release_minutes,
              'guestSignInEnabled', coalesce(p.guest_sign_in_enabled,
                ${DEFAULT_PC_SETTINGS.guestSignInEnabled}::boolean),
              'offlineTimeoutSeconds', coalesce(p.offline_timeout_seconds,
                ${DEFAULT_PC_SETTINGS.offlineTimeoutSeconds}::int),
              'staffLocked', st.staff_locked, 'maintenance', st.service_state <> 'in_service',
              'session', CASE WHEN s.id IS NOT NULL THEN jsonb_build_object(
                'sessionId', s.id, 'bootId', s.boot_id, 'customerKind', c.kind,
                'displayName', c.display_name, 'startedAt', ${utc(sql`s.started_at`)}) END
            )) END AS "seat"
          FROM jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb)
            AS x("deviceId" uuid, "setupKeyId" uuid)
          JOIN devices d ON d.id = x."deviceId"
          LEFT JOIN hosts h ON h.device_id = d.id
          LEFT JOIN stations st ON st.id = h.station_id
          LEFT JOIN branch_pc_settings p ON p.branch_id = d.branch_id
          LEFT JOIN sessions s ON s.station_id = st.id AND s.status <> 'ended'
          LEFT JOIN customers c ON c.id = s.customer_id`,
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
