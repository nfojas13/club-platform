import { sql } from 'drizzle-orm';
import type { Transaction } from './database.js';

/** The SQL of host groups, stations and layouts (P2-07). Every query names the branch. */

export type HostGroupRow = {
  readonly id: string;
  readonly branchId: string;
  readonly name: string;
  readonly version: number;
};

export type StationRow = {
  readonly id: string;
  readonly branchId: string;
  readonly number: number;
  readonly name: string;
  readonly hostGroupId: string | null;
  readonly serviceState: 'in_service' | 'maintenance' | 'out_of_order';
  readonly lockMode: 'follow_image' | 'lock_on' | 'lock_off';
  readonly trialReleaseMinutes: number | null;
  readonly retired: boolean;
  readonly deviceId: string | null;
  readonly version: number;
};

export type LayoutItemRow = {
  readonly stationId: string;
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
};

export type LayoutRow = {
  readonly id: string;
  readonly branchId: string;
  readonly name: string;
  readonly version: number;
};

export type PlaceKind = 'host_group' | 'station' | 'layout';
const TABLES = { host_group: 'host_groups', station: 'stations', layout: 'layouts' } as const;

interface Page {
  readonly limit: number;
  readonly afterId?: string;
}

const after = (column: string, page: Page) =>
  page.afterId === undefined ? sql`` : sql`AND ${sql.raw(column)} > ${page.afterId}`;

const GROUP = sql`id AS "id", branch_id AS "branchId", name AS "name", version AS "version"`;
const STATION = sql`SELECT s.id AS "id", s.branch_id AS "branchId", s.number AS "number",
  s.name AS "name", s.host_group_id AS "hostGroupId", s.service_state AS "serviceState",
  s.lock_mode AS "lockMode", s.trial_release_minutes AS "trialReleaseMinutes",
  s.retired AS "retired", h.device_id AS "deviceId", s.version AS "version"
  FROM stations s LEFT JOIN hosts h ON h.station_id = s.id`;

export const placesRepository = {
  async branchOf(tx: Transaction, kind: PlaceKind, id: string): Promise<string | undefined> {
    const res = await tx.db.execute<{ branchId: string }>(
      sql`SELECT branch_id AS "branchId" FROM ${sql.raw(TABLES[kind])} WHERE id = ${id}`,
    );
    return res.rows[0]?.branchId;
  },

  // ------------------------------------------------------------------ host groups

  async listGroups(tx: Transaction, branchId: string, page: Page): Promise<HostGroupRow[]> {
    const res = await tx.db.execute<HostGroupRow>(
      sql`SELECT ${GROUP} FROM host_groups WHERE branch_id = ${branchId} ${after('id', page)}
          ORDER BY id LIMIT ${page.limit}`,
    );
    return res.rows;
  },

  async findGroup(
    tx: Transaction,
    branchId: string,
    id: string,
    lock = false,
  ): Promise<HostGroupRow | undefined> {
    const res = await tx.db.execute<HostGroupRow>(
      sql`SELECT ${GROUP} FROM host_groups WHERE id = ${id} AND branch_id = ${branchId}
          ${lock ? sql`FOR UPDATE` : sql``}`,
    );
    return res.rows[0];
  },

  async insertGroup(tx: Transaction, row: { id: string; branchId: string; name: string }) {
    await tx.db.execute(
      sql`INSERT INTO host_groups (id, branch_id, name)
          VALUES (${row.id}, ${row.branchId}, ${row.name})`,
    );
  },

  async renameGroup(tx: Transaction, id: string, name: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE host_groups SET name = ${name}, version = version + 1 WHERE id = ${id}`,
    );
  },

  /** Seats in the group, or the group new PCs go into. */
  async groupInUse(tx: Transaction, id: string): Promise<boolean> {
    const res = await tx.db.execute<{ used: boolean }>(
      sql`SELECT (EXISTS (SELECT 1 FROM stations WHERE host_group_id = ${id})
            OR EXISTS (SELECT 1 FROM branch_pc_settings WHERE default_host_group_id = ${id}))
            AS "used"`,
    );
    return res.rows[0]?.used === true;
  },

  async deleteGroup(tx: Transaction, id: string): Promise<void> {
    await tx.db.execute(sql`DELETE FROM host_groups WHERE id = ${id}`);
  },

  // ------------------------------------------------------------------ stations

  async listStations(
    tx: Transaction,
    branchId: string,
    page: Page & { includeRetired: boolean },
  ): Promise<StationRow[]> {
    const retired = page.includeRetired ? sql`` : sql`AND NOT s.retired`;
    const res = await tx.db.execute<StationRow>(
      sql`${STATION} WHERE s.branch_id = ${branchId} ${retired} ${after('s.id', page)}
          ORDER BY s.id LIMIT ${page.limit}`,
    );
    return res.rows;
  },

  /** `lock` holds the seat against every other writer, a PC being put on it included. */
  async findStation(
    tx: Transaction,
    branchId: string,
    id: string,
    lock = false,
  ): Promise<StationRow | undefined> {
    if (lock) {
      // Locked first, then read in a new statement, so that a PC seated meanwhile is seen.
      await tx.db.execute(
        sql`SELECT 1 FROM stations WHERE id = ${id} AND branch_id = ${branchId} FOR UPDATE`,
      );
    }
    const res = await tx.db.execute<StationRow>(
      sql`${STATION} WHERE s.id = ${id} AND s.branch_id = ${branchId}`,
    );
    return res.rows[0];
  },

  async updateStation(
    tx: Transaction,
    row: Pick<
      StationRow,
      'id' | 'number' | 'name' | 'hostGroupId' | 'lockMode' | 'trialReleaseMinutes'
    >,
  ): Promise<void> {
    await tx.db.execute(
      sql`UPDATE stations SET number = ${row.number}, name = ${row.name},
            host_group_id = ${row.hostGroupId}, lock_mode = ${row.lockMode},
            trial_release_minutes = ${row.trialReleaseMinutes}, version = version + 1
          WHERE id = ${row.id}`,
    );
  },

  /** Off the map and out of its group and layouts. Returns how many layouts changed. */
  async retireStation(tx: Transaction, id: string): Promise<number> {
    const layouts = await tx.db.execute(
      sql`UPDATE layouts SET version = version + 1
          WHERE id IN (SELECT layout_id FROM layout_items WHERE station_id = ${id})
          RETURNING id`,
    );
    await tx.db.execute(sql`DELETE FROM layout_items WHERE station_id = ${id}`);
    await tx.db.execute(
      sql`UPDATE stations SET retired = true, host_group_id = NULL, version = version + 1
          WHERE id = ${id}`,
    );
    return layouts.rows.length;
  },

  /** The seats of the branch that are on the map, among these ids. */
  async shownStations(
    tx: Transaction,
    branchId: string,
    ids: readonly string[],
  ): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const res = await tx.db.execute<{ id: string }>(
      sql`SELECT id AS "id" FROM stations WHERE branch_id = ${branchId} AND NOT retired
          AND id IN (${sql.join(
            ids.map((id) => sql`${id}`),
            sql`, `,
          )})`,
    );
    return new Set(res.rows.map((row) => row.id));
  },

  // ------------------------------------------------------------------ layouts

  async listLayouts(tx: Transaction, branchId: string, page: Page): Promise<LayoutRow[]> {
    const res = await tx.db.execute<LayoutRow>(
      sql`SELECT ${GROUP} FROM layouts WHERE branch_id = ${branchId} ${after('id', page)}
          ORDER BY id LIMIT ${page.limit}`,
    );
    return res.rows;
  },

  async findLayout(
    tx: Transaction,
    branchId: string,
    id: string,
    lock = false,
  ): Promise<LayoutRow | undefined> {
    const res = await tx.db.execute<LayoutRow>(
      sql`SELECT ${GROUP} FROM layouts WHERE id = ${id} AND branch_id = ${branchId}
          ${lock ? sql`FOR UPDATE` : sql``}`,
    );
    return res.rows[0];
  },

  async layoutItems(tx: Transaction, layoutId: string): Promise<LayoutItemRow[]> {
    const res = await tx.db.execute<LayoutItemRow>(
      sql`SELECT station_id AS "stationId", x AS "x", y AS "y", rotation AS "rotation"
          FROM layout_items WHERE layout_id = ${layoutId} ORDER BY station_id`,
    );
    return res.rows;
  },

  async insertLayout(tx: Transaction, row: { id: string; branchId: string; name: string }) {
    await tx.db.execute(
      sql`INSERT INTO layouts (id, branch_id, name)
          VALUES (${row.id}, ${row.branchId}, ${row.name})`,
    );
  },

  async updateLayout(tx: Transaction, id: string, name: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE layouts SET name = ${name}, version = version + 1 WHERE id = ${id}`,
    );
  },

  async replaceItems(
    tx: Transaction,
    layout: { id: string; branchId: string },
    items: readonly LayoutItemRow[],
  ): Promise<void> {
    await tx.db.execute(sql`DELETE FROM layout_items WHERE layout_id = ${layout.id}`);
    if (items.length === 0) return;
    const rows = items.map(
      (i) => sql`(${layout.id}, ${i.stationId}, ${layout.branchId}, ${i.x}, ${i.y}, ${i.rotation})`,
    );
    await tx.db.execute(
      sql`INSERT INTO layout_items (layout_id, station_id, branch_id, x, y, rotation)
          VALUES ${sql.join(rows, sql`, `)}`,
    );
  },

  async deleteLayout(tx: Transaction, id: string): Promise<void> {
    await tx.db.execute(sql`DELETE FROM layouts WHERE id = ${id}`);
  },
};
