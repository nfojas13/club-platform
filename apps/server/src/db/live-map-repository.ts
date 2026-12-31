import { sql } from 'drizzle-orm';
import type { Database } from './database.js';
import { DUPLICATE_SECONDS } from './device-repository.js';

/**
 * The SQL of the live map (P2-14, ADR 0019): one round of the reader. Never a query per seat: the
 * clock, one query for all seats and one for all sessions.
 */

export interface MapRequest {
  readonly stationIds: readonly string[];
  /** The seats of these PCs. */
  readonly deviceIds: readonly string[];
  /** Every seat that is not retired of these branches. */
  readonly branchIds: readonly string[];
  readonly sessionIds: readonly string[];
}

export type MapSeatRow = {
  readonly stationId: string;
  readonly branchId: string;
  readonly number: number;
  readonly name: string;
  readonly hostGroupId: string | null;
  readonly serviceState: 'in_service' | 'maintenance' | 'out_of_order';
  readonly staffLocked: boolean;
  readonly lockMode: 'follow_image' | 'lock_on' | 'lock_off';
  readonly trialReleaseMinutes: number | null;
  readonly retired: boolean;
  readonly version: number;
  readonly deviceId: string | null;
  readonly deviceStatus: 'active' | 'blocked' | 'removed' | null;
  readonly clientVersion: string | null;
  /** How long the PC stays marked as a duplicate; null or not positive: it is not. */
  readonly duplicateLeftMs: number | null;
  /** The open session of the seat. */
  readonly session: {
    readonly id: string;
    readonly customerKind: 'member' | 'guest';
    readonly displayName: string;
    readonly status: 'suspended' | 'active' | 'pending';
    readonly startedAt: string;
    readonly version: number;
  } | null;
};

export type MapSessionRow = {
  readonly id: string;
  readonly branchId: string;
  readonly stationId: string;
  readonly status: 'suspended' | 'active' | 'pending' | 'ended';
  readonly customerKind: 'member' | 'guest';
  readonly displayName: string;
  readonly startedAt: string;
  readonly pendingSince: string | null;
  readonly endedAt: string | null;
  readonly endReason: string | null;
  readonly version: number;
};

export interface MapRead {
  /** The database clock of the read, in milliseconds since 1970. */
  readonly now: number;
  readonly seats: readonly MapSeatRow[];
  readonly sessions: readonly MapSessionRow[];
}

/** A time as the contract writes it: UTC, ending in Z. */
const utc = (column: string) =>
  sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

const uuids = (ids: readonly string[]) => sql`${sql.param([...ids])}::uuid[]`;

export function readLiveMap(database: Database, request: MapRequest): Promise<MapRead> {
  // One snapshot for both queries, so that a seat and its session agree.
  return database.withTransaction({ isolation: 'repeatable read', readOnly: true }, async (tx) => {
    const clock = await tx.db.execute<{ now: string }>(
      sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS "now"`,
    );
    const now = Number(clock.rows[0]?.now);
    const seats = await tx.db.execute<MapSeatRow>(
      sql`SELECT st.id AS "stationId", st.branch_id AS "branchId", st.number AS "number",
            st.name AS "name", st.host_group_id AS "hostGroupId",
            st.service_state AS "serviceState", st.staff_locked AS "staffLocked",
            st.lock_mode AS "lockMode", st.trial_release_minutes AS "trialReleaseMinutes",
            st.retired AS "retired", st.version AS "version", d.id AS "deviceId",
            d.status AS "deviceStatus", d.client_version AS "clientVersion",
            (extract(epoch FROM d.duplicate_seen_at
              + make_interval(secs => ${sql.raw(String(DUPLICATE_SECONDS))}) - clock_timestamp())
              * 1000)::float8 AS "duplicateLeftMs",
            CASE WHEN s.id IS NOT NULL THEN jsonb_build_object(
              'id', s.id, 'customerKind', c.kind, 'displayName', c.display_name,
              'status', s.status, 'startedAt', ${utc('s.started_at')}, 'version', s.version)
            END AS "session"
          FROM stations st
          LEFT JOIN hosts h ON h.station_id = st.id
          LEFT JOIN devices d ON d.id = h.device_id
          LEFT JOIN sessions s ON s.station_id = st.id AND s.status <> 'ended'
          LEFT JOIN customers c ON c.id = s.customer_id
          WHERE st.id IN (
            SELECT unnest(${uuids(request.stationIds)})
            UNION SELECT station_id FROM hosts WHERE device_id = ANY(${uuids(request.deviceIds)})
            UNION SELECT id FROM stations
              WHERE branch_id = ANY(${uuids(request.branchIds)}) AND NOT retired)
          ORDER BY st.number, st.id`,
    );
    if (request.sessionIds.length === 0) return { now, seats: seats.rows, sessions: [] };
    const sessions = await tx.db.execute<MapSessionRow>(
      sql`SELECT s.id AS "id", s.branch_id AS "branchId", s.station_id AS "stationId",
            s.status AS "status", c.kind AS "customerKind", c.display_name AS "displayName",
            ${utc('s.started_at')} AS "startedAt", ${utc('s.pending_since')} AS "pendingSince",
            ${utc('s.ended_at')} AS "endedAt", s.end_reason AS "endReason", s.version AS "version"
          FROM sessions s JOIN customers c ON c.id = s.customer_id
          WHERE s.id = ANY(${uuids(request.sessionIds)})`,
    );
    return { now, seats: seats.rows, sessions: sessions.rows };
  });
}
