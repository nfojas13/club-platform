import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './database.js';

/**
 * The SQL of adding PCs and of setup keys (P2-06, ADR 0023). Every time comes from PostgreSQL.
 * A setup key is only ever seen here as its hash.
 */

export interface LiveKey {
  readonly id: string;
  readonly branchId: string;
  readonly keyId: string;
}

export type DeviceRow = {
  readonly id: string;
  readonly branchId: string;
  readonly status: 'active' | 'blocked' | 'removed';
};

export type SeatRow = {
  readonly stationId: string;
  readonly number: number;
  readonly name: string;
};

export type SetupKeyRow = {
  readonly id: string;
  readonly branchId: string;
  readonly keyId: string;
  readonly createdAt: string;
  readonly revokedAt: string | null;
};

export interface PcReport {
  readonly computerName: string | null;
  readonly ipAddress: string | null;
  readonly clientVersion: string;
}

const iso = (column: string): SQL =>
  sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);

const KEY_COLUMNS = sql`id AS "id", branch_id AS "branchId", key_id AS "keyId",
  ${iso('created_at')} AS "createdAt", ${iso('revoked_at')} AS "revokedAt"`;

export const deviceRepository = {
  /** The stored hash of a live key of an active branch, to prove that the server knows it. */
  async findLiveKeyHash(tx: Transaction, keyId: string): Promise<string | undefined> {
    const res = await tx.db.execute<{ keyHash: string }>(
      sql`SELECT k.key_hash AS "keyHash" FROM setup_keys k
          JOIN branches b ON b.id = k.branch_id AND b.status = 'active'
          WHERE k.key_id = ${keyId} AND k.revoked_at IS NULL`,
    );
    return res.rows[0]?.keyHash;
  },

  /**
   * The live key with this hash, of an active branch. No row lock: a caller that acts on it first
   * takes the PC lock of the branch (`shareBranchPcs`) and then reads it again.
   */
  async findLiveKey(tx: Transaction, keyHash: string): Promise<LiveKey | undefined> {
    const res = await tx.db.execute<{ id: string; branchId: string; keyId: string }>(
      sql`SELECT k.id AS "id", k.branch_id AS "branchId", k.key_id AS "keyId" FROM setup_keys k
          JOIN branches b ON b.id = k.branch_id AND b.status = 'active'
          WHERE k.key_hash = ${keyHash} AND k.revoked_at IS NULL`,
    );
    return res.rows[0];
  },

  async findDevice(tx: Transaction, mac: string, lock: boolean): Promise<DeviceRow | undefined> {
    const res = await tx.db.execute<DeviceRow>(
      sql`SELECT id AS "id", branch_id AS "branchId", status AS "status" FROM devices
          WHERE mac_address = ${mac}::macaddr ${lock ? sql`FOR UPDATE` : sql``}`,
    );
    return res.rows[0];
  },

  async findSeat(tx: Transaction, deviceId: string): Promise<SeatRow | undefined> {
    const res = await tx.db.execute<SeatRow>(
      sql`SELECT s.id AS "stationId", s.number AS "number", s.name AS "name"
          FROM hosts h JOIN stations s ON s.id = h.station_id
          WHERE h.device_id = ${deviceId}`,
    );
    return res.rows[0];
  },

  /** What the PC reports about itself. Not a change staff made, so `version` stays. */
  async reportSeen(tx: Transaction, deviceId: string, report: PcReport): Promise<void> {
    await tx.db.execute(
      sql`UPDATE devices SET computer_name = ${report.computerName},
            ip_address = ${report.ipAddress}::inet, client_version = ${report.clientVersion},
            last_seen_at = statement_timestamp()
          WHERE id = ${deviceId}`,
    );
  },

  /** One PC is added to a branch at a time, so that numbers and the limit cannot be raced. */
  async lockAdding(tx: Transaction, branchId: string): Promise<void> {
    await tx.db.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'pc-add:' + branchId}, 0))`,
    );
  },

  /** Active PCs of the branch that are on a seat: blocked and removed ones do not count. */
  async activeSeated(tx: Transaction, branchId: string): Promise<number> {
    const res = await tx.db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS "count" FROM devices d JOIN hosts h ON h.device_id = d.id
          WHERE d.branch_id = ${branchId} AND d.status = 'active'`,
    );
    return res.rows[0]?.count ?? 0;
  },

  /** PCs added to the branch within the window, and when the oldest of them leaves it. */
  async recentlyAdded(
    tx: Transaction,
    branchId: string,
    windowSeconds: number,
  ): Promise<{ count: number; retryAfterSeconds: number }> {
    const window = sql`make_interval(secs => ${windowSeconds}::double precision)`;
    const res = await tx.db.execute<{ count: number; wait: number | null }>(
      sql`SELECT count(*)::int AS "count",
            ceil(extract(epoch FROM (min(added_at) + ${window} - statement_timestamp())))::int AS "wait"
          FROM devices
          WHERE branch_id = ${branchId} AND added_at > statement_timestamp() - ${window}`,
    );
    const row = res.rows[0];
    return { count: row?.count ?? 0, retryAfterSeconds: Math.max(1, row?.wait ?? 1) };
  },

  /** Undefined when another transaction added this address first. */
  async insertDevice(
    tx: Transaction,
    row: { id: string; branchId: string; mac: string } & PcReport,
  ): Promise<string | undefined> {
    const res = await tx.db.execute<{ id: string }>(
      sql`INSERT INTO devices (id, branch_id, mac_address, computer_name, ip_address,
            client_version, added_at, last_seen_at)
          VALUES (${row.id}, ${row.branchId}, ${row.mac}::macaddr, ${row.computerName},
            ${row.ipAddress}::inet, ${row.clientVersion}, statement_timestamp(),
            statement_timestamp())
          ON CONFLICT (mac_address) DO NOTHING
          RETURNING id`,
    );
    return res.rows[0]?.id;
  },

  /** A removed PC that staff allowed again is added afresh, in the branch of its key. */
  async addAgain(
    tx: Transaction,
    deviceId: string,
    branchId: string,
    report: PcReport,
  ): Promise<void> {
    await tx.db.execute(
      sql`UPDATE devices SET branch_id = ${branchId}, computer_name = ${report.computerName},
            ip_address = ${report.ipAddress}::inet, client_version = ${report.clientVersion},
            added_at = statement_timestamp(), last_seen_at = statement_timestamp(),
            version = version + 1
          WHERE id = ${deviceId}`,
    );
  },

  async takenNumbers(tx: Transaction, branchId: string): Promise<Set<number>> {
    const res = await tx.db.execute<{ number: number }>(
      sql`SELECT number AS "number" FROM stations WHERE branch_id = ${branchId} AND NOT retired`,
    );
    return new Set(res.rows.map((row) => row.number));
  },

  async defaultHostGroup(tx: Transaction, branchId: string): Promise<string | null> {
    const res = await tx.db.execute<{ id: string | null }>(
      sql`SELECT default_host_group_id AS "id" FROM branch_pc_settings
          WHERE branch_id = ${branchId}`,
    );
    return res.rows[0]?.id ?? null;
  },

  /** False when the number was taken meanwhile (staff renumbered a seat). */
  async insertStation(
    tx: Transaction,
    row: {
      id: string;
      branchId: string;
      hostGroupId: string | null;
      number: number;
      name: string;
    },
  ): Promise<boolean> {
    const res = await tx.db.execute(
      sql`INSERT INTO stations (id, branch_id, host_group_id, number, name)
          VALUES (${row.id}, ${row.branchId}, ${row.hostGroupId}, ${row.number}, ${row.name})
          ON CONFLICT (branch_id, number) WHERE NOT retired DO NOTHING
          RETURNING id`,
    );
    return res.rows.length === 1;
  },

  async insertHost(
    tx: Transaction,
    row: { stationId: string; branchId: string; deviceId: string },
  ): Promise<void> {
    await tx.db.execute(
      sql`INSERT INTO hosts (station_id, branch_id, device_id)
          VALUES (${row.stationId}, ${row.branchId}, ${row.deviceId})`,
    );
  },

  // ------------------------------------------------------------------ setup codes

  /** Newest first: ids are UUIDv7. */
  async listKeys(
    tx: Transaction,
    branchId: string,
    query: { limit: number; beforeId?: string },
  ): Promise<SetupKeyRow[]> {
    const before = query.beforeId === undefined ? sql`` : sql`AND id < ${query.beforeId}`;
    const res = await tx.db.execute<SetupKeyRow>(
      sql`SELECT ${KEY_COLUMNS} FROM setup_keys WHERE branch_id = ${branchId} ${before}
          ORDER BY id DESC LIMIT ${query.limit}`,
    );
    return res.rows;
  },

  async findKey(tx: Transaction, branchId: string, id: string): Promise<SetupKeyRow | undefined> {
    const res = await tx.db.execute<SetupKeyRow>(
      sql`SELECT ${KEY_COLUMNS} FROM setup_keys WHERE id = ${id} AND branch_id = ${branchId}`,
    );
    return res.rows[0];
  },

  async branchOfKey(tx: Transaction, id: string): Promise<string | undefined> {
    const res = await tx.db.execute<{ branchId: string }>(
      sql`SELECT branch_id AS "branchId" FROM setup_keys WHERE id = ${id}`,
    );
    return res.rows[0]?.branchId;
  },

  async liveSlots(tx: Transaction, branchId: string): Promise<number[]> {
    const res = await tx.db.execute<{ slot: number }>(
      sql`SELECT slot AS "slot" FROM setup_keys
          WHERE branch_id = ${branchId} AND revoked_at IS NULL`,
    );
    return res.rows.map((row) => row.slot);
  },

  async insertKey(
    tx: Transaction,
    row: { id: string; branchId: string; slot: number; keyHash: string; keyId: string },
  ): Promise<void> {
    await tx.db.execute(
      sql`INSERT INTO setup_keys (id, branch_id, slot, key_hash, key_id)
          VALUES (${row.id}, ${row.branchId}, ${row.slot}, ${row.keyHash}, ${row.keyId})`,
    );
  },

  /** False when it was revoked already: a revoked key is never written again. */
  async revokeKey(tx: Transaction, id: string): Promise<boolean> {
    const res = await tx.db.execute(
      sql`UPDATE setup_keys SET revoked_at = statement_timestamp()
          WHERE id = ${id} AND revoked_at IS NULL
          RETURNING id`,
    );
    return res.rows.length === 1;
  },

  async isBranchActive(tx: Transaction, branchId: string): Promise<boolean> {
    const res = await tx.db.execute<{ status: string }>(
      sql`SELECT status AS "status" FROM branches WHERE id = ${branchId}`,
    );
    return res.rows[0]?.status === 'active';
  },
};
