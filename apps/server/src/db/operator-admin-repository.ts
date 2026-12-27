import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './database.js';
import { idleExpired } from './idle-session.js';

/**
 * The only SQL of the operators API (P1-17), and the only file that writes `operator_assignments`
 * and `permission_set_items`: a test fails when another file does. No method updates a
 * column the database does not allow the application role to change; `auth_version` and the
 * revocation of sessions on a disable or a password change are done by triggers (ADR 0018). Every
 * method takes the caller's transaction, and every writer holds the management lock (see
 * `lockManagement`) and the row locks of `PermissionService` first. Who may do what is decided
 * elsewhere (`PermissionService`, `@club/domain`); nothing here reads a permission to decide.
 */

export type OperatorRow = {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  readonly status: 'active' | 'disabled';
  readonly mustChangePassword: boolean;
  /** UTC, `YYYY-MM-DDTHH:MM:SS.mmmZ`; null when the password is not a temporary one. */
  readonly mustChangeBy: string | null;
  /** The deadline has passed, by the database clock; false without a deadline. */
  readonly mustChangeExpired: boolean;
  readonly version: number;
};

/** One operator who has a given set. */
export type SetHolderRow = {
  readonly operatorId: string;
  readonly username: string;
  readonly displayName: string;
  readonly status: 'active' | 'disabled';
  readonly allBranches: boolean;
  readonly branchIds: readonly string[];
};

export type AssignmentRow = {
  readonly id: string;
  readonly operatorId: string;
  readonly permissionSetId: string;
  /** Null: all branches. */
  readonly branchId: string | null;
};

export type SetRow = {
  readonly id: string;
  readonly name: string;
  readonly systemKey: string | null;
  readonly version: number;
  readonly permissions: readonly string[];
};

export type SessionRow = {
  readonly id: string;
  readonly app: string;
  readonly deviceLabel: string | null;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly expiresAt: string;
  readonly absoluteExpiresAt: string;
};

export type BranchRow = {
  readonly id: string;
  readonly status: string;
};

const MS = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
const US = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const ts = (column: string, format = MS): SQL =>
  sql.raw(`to_char(${column} AT TIME ZONE 'UTC', ${format})`);

const OPERATOR_COLUMNS = sql`
  o.id::text AS "id", o.username AS "username", o.display_name AS "displayName",
  o.status AS "status", o.must_change_password AS "mustChangePassword",
  ${ts('o.must_change_by')} AS "mustChangeBy",
  coalesce(o.must_change_by <= now(), false) AS "mustChangeExpired", o.version AS "version"`;

const uuidList = (ids: readonly string[]): SQL =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

/** The `%`, `_` and `\` of a user's search text are plain characters. */
export function escapeLike(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

const first = <T>(rows: readonly T[]): T | undefined => rows[0];

export const operatorAdminRepository = {
  async find(tx: Transaction, id: string): Promise<OperatorRow | undefined> {
    const res = await tx.db.execute<OperatorRow>(
      sql`SELECT ${OPERATOR_COLUMNS} FROM operators o WHERE o.id = ${id}::uuid`,
    );
    return first(res.rows);
  },

  /** The app of a session (`manager_web` or `manager_mobile`), for the audit entry of its owner's change. */
  async sessionApp(
    tx: Transaction,
    sessionId: string,
  ): Promise<'manager_web' | 'manager_mobile' | undefined> {
    const res = await tx.db.execute<{ app: 'manager_web' | 'manager_mobile' }>(
      sql`SELECT app FROM operator_sessions WHERE id = ${sessionId}::uuid`,
    );
    return first(res.rows)?.app;
  },

  async usernameTaken(tx: Transaction, username: string): Promise<boolean> {
    const res = await tx.db.execute(
      sql`SELECT 1 FROM operators WHERE lower(username) = lower(${username})`,
    );
    return res.rows.length > 0;
  },

  /** Oldest first (UUID v7 ids), so the order never depends on the collation of text. */
  async list(
    tx: Transaction,
    query: {
      readonly afterId?: string;
      readonly limit: number;
      readonly status?: string;
      readonly prefix?: string;
    },
  ): Promise<OperatorRow[]> {
    const conditions: SQL[] = [sql`true`];
    if (query.afterId !== undefined) conditions.push(sql`o.id > ${query.afterId}::uuid`);
    if (query.status !== undefined) conditions.push(sql`o.status = ${query.status}`);
    if (query.prefix !== undefined) {
      const pattern = `${escapeLike(query.prefix.toLowerCase())}%`;
      conditions.push(
        sql`(lower(o.username) LIKE ${pattern} ESCAPE '\\' OR lower(o.display_name) LIKE ${pattern} ESCAPE '\\')`,
      );
    }
    const res = await tx.db.execute<OperatorRow>(
      sql`SELECT ${OPERATOR_COLUMNS} FROM operators o WHERE ${sql.join(conditions, sql` AND `)}
          ORDER BY o.id LIMIT ${query.limit}`,
    );
    return res.rows;
  },

  async assignmentsOf(tx: Transaction, operatorIds: readonly string[]): Promise<AssignmentRow[]> {
    if (operatorIds.length === 0) return [];
    const res = await tx.db.execute<AssignmentRow>(
      sql`SELECT a.id::text AS "id", a.operator_id::text AS "operatorId",
                 a.permission_set_id::text AS "permissionSetId", a.branch_id::text AS "branchId"
          FROM operator_assignments a WHERE a.operator_id IN (${uuidList(operatorIds)})
          ORDER BY a.id`,
    );
    return res.rows;
  },

  /** Everyone assigned to the branch, ordered by id (the order in which their rows are locked). */
  async operatorIdsOfBranch(tx: Transaction, branchId: string): Promise<string[]> {
    const res = await tx.db.execute<{ id: string }>(
      sql`SELECT DISTINCT a.operator_id AS "id" FROM operator_assignments a
          WHERE a.branch_id = ${branchId}::uuid ORDER BY a.operator_id`,
    );
    return res.rows.map((r) => r.id);
  },

  /** Active operators other than `exceptId` that hold the Owner set for all branches. */
  async countActiveOwnersExcept(tx: Transaction, exceptId: string): Promise<number> {
    const res = await tx.db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM operators o
          WHERE o.status = 'active' AND o.id <> ${exceptId}::uuid
            AND EXISTS (SELECT 1 FROM operator_assignments a
                        JOIN permission_sets s ON s.id = a.permission_set_id
                        WHERE a.operator_id = o.id AND a.branch_id IS NULL AND s.system_key = 'owner')`,
    );
    return Number(first(res.rows)?.n ?? 0);
  },

  async insert(
    tx: Transaction,
    row: {
      readonly username: string;
      readonly displayName: string;
      readonly passwordHash: string;
      readonly temporaryPasswordHours: number;
    },
  ): Promise<string> {
    const res = await tx.db.execute<{ id: string }>(
      sql`INSERT INTO operators (id, username, display_name, password_hash, status,
                                 must_change_password, must_change_by, auth_version, version)
          VALUES (uuidv7(), ${row.username}, ${row.displayName}, ${row.passwordHash}, 'active',
                  true, now() + make_interval(hours => ${row.temporaryPasswordHours}), 1, 1)
          RETURNING id::text AS id`,
    );
    const id = first(res.rows)?.id;
    if (id === undefined) throw new Error('The operator was not inserted');
    return id;
  },

  /** The first owner (server command): the person chose the password, so it is not temporary. */
  async insertFirstOwner(
    tx: Transaction,
    row: {
      readonly username: string;
      readonly displayName: string;
      readonly passwordHash: string;
    },
  ): Promise<string> {
    const res = await tx.db.execute<{ id: string }>(
      sql`INSERT INTO operators (id, username, display_name, password_hash, must_change_password)
          VALUES (uuidv7(), ${row.username}, ${row.displayName}, ${row.passwordHash}, false)
          RETURNING id::text AS id`,
    );
    const id = first(res.rows)?.id;
    if (id === undefined) throw new Error('The operator was not inserted');
    return id;
  },

  /** True when anyone holds the Owner set, disabled operators included. */
  async ownerExists(tx: Transaction): Promise<boolean> {
    const res = await tx.db.execute(
      sql`SELECT 1 FROM operator_assignments a JOIN permission_sets s ON s.id = a.permission_set_id
          WHERE s.system_key = 'owner' LIMIT 1`,
    );
    return res.rows.length > 0;
  },

  async ownerSetId(tx: Transaction): Promise<string> {
    const res = await tx.db.execute<{ id: string }>(
      sql`SELECT id::text AS id FROM permission_sets WHERE system_key = 'owner'`,
    );
    const id = first(res.rows)?.id;
    if (id === undefined) throw new Error('The Owner permission set is missing');
    return id;
  },

  async rename(tx: Transaction, id: string, displayName: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE operators SET display_name = ${displayName}, version = version + 1 WHERE id = ${id}::uuid`,
    );
  },

  /**
   * New temporary password. The trigger raises `auth_version` and ends every session (no
   * `club.keep_session` is set: an administrator's reset keeps none).
   */
  async setTemporaryPassword(
    tx: Transaction,
    id: string,
    passwordHash: string,
    hours: number,
  ): Promise<void> {
    await tx.db.execute(
      sql`UPDATE operators SET password_hash = ${passwordHash}, must_change_password = true,
            must_change_by = now() + make_interval(hours => ${hours}), version = version + 1
          WHERE id = ${id}::uuid`,
    );
  },

  /**
   * Disables, and expires the temporary password at once, so the account has no usable password
   * until an administrator resets it. The trigger revokes the sessions and raises `auth_version`.
   */
  async disable(tx: Transaction, id: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE operators SET status = 'disabled', must_change_password = true,
            must_change_by = now(), version = version + 1 WHERE id = ${id}::uuid`,
    );
  },

  /** Active again; `mustChangePassword` stays true and an expired or missing deadline stays expired. */
  async enable(tx: Transaction, id: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE operators SET status = 'active', must_change_password = true,
            must_change_by = COALESCE(must_change_by, now()), version = version + 1
          WHERE id = ${id}::uuid`,
    );
  },

  /** Assignments changed: the cached permissions of the operator end (auth_version) and the row has a new version. */
  async touchForAssignments(tx: Transaction, id: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE operators SET auth_version = auth_version + 1, version = version + 1 WHERE id = ${id}::uuid`,
    );
  },

  /** Cached permissions of the operator end (their access tokens carry the old version); `version` is not touched. */
  async bumpAuthVersion(tx: Transaction, id: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE operators SET auth_version = auth_version + 1 WHERE id = ${id}::uuid`,
    );
  },

  async deleteAssignments(tx: Transaction, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await tx.db.execute(sql`DELETE FROM operator_assignments WHERE id IN (${uuidList(ids)})`);
  },

  async insertAssignments(
    tx: Transaction,
    operatorId: string,
    rows: readonly { readonly permissionSetId: string; readonly branchId: string | null }[],
  ): Promise<void> {
    for (const row of rows) {
      await tx.db.execute(
        sql`INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
            VALUES (uuidv7(), ${operatorId}::uuid, ${row.permissionSetId}::uuid, ${row.branchId}::uuid)`,
      );
    }
  },

  async listSets(
    tx: Transaction,
    query: { readonly afterId?: string; readonly limit: number },
  ): Promise<SetRow[]> {
    const after = query.afterId === undefined ? sql`true` : sql`s.id > ${query.afterId}::uuid`;
    const res = await tx.db.execute<SetRow>(
      sql`SELECT s.id::text AS "id", s.name AS "name", s.system_key AS "systemKey", s.version AS "version",
                 COALESCE(array_agg(i.permission_key ORDER BY i.permission_key)
                          FILTER (WHERE i.permission_key IS NOT NULL), ARRAY[]::text[]) AS "permissions"
          FROM permission_sets s LEFT JOIN permission_set_items i ON i.permission_set_id = s.id
          WHERE ${after} GROUP BY s.id ORDER BY s.id LIMIT ${query.limit}`,
    );
    return res.rows;
  },

  /** Whether a temporary password's deadline has passed, by the database clock. */
  async deadlinePassed(tx: Transaction, deadline: string): Promise<boolean> {
    const res = await tx.db.execute<{ passed: boolean }>(
      sql`SELECT ${deadline}::timestamptz <= now() AS "passed"`,
    );
    return first(res.rows)?.passed ?? false;
  },

  /** The system key and the keys of each of the sets, in one query. */
  async setsByIds(
    tx: Transaction,
    ids: readonly string[],
  ): Promise<Pick<SetRow, 'id' | 'systemKey' | 'permissions'>[]> {
    if (ids.length === 0) return [];
    const res = await tx.db.execute<Pick<SetRow, 'id' | 'systemKey' | 'permissions'>>(
      sql`SELECT s.id::text AS "id", s.system_key AS "systemKey",
                 ARRAY(SELECT i.permission_key FROM permission_set_items i
                       WHERE i.permission_set_id = s.id) AS "permissions"
          FROM permission_sets s WHERE s.id IN (${uuidList(ids)})`,
    );
    return res.rows;
  },

  /** Distinct operators per set, in one query; a set nobody has is missing from the map. */
  async holderCounts(tx: Transaction, setIds: readonly string[]): Promise<Map<string, number>> {
    if (setIds.length === 0) return new Map();
    const res = await tx.db.execute<{ id: string; n: number }>(
      sql`SELECT a.permission_set_id::text AS "id", count(DISTINCT a.operator_id)::int AS "n"
          FROM operator_assignments a WHERE a.permission_set_id IN (${uuidList(setIds)})
          GROUP BY a.permission_set_id`,
    );
    return new Map(res.rows.map((r) => [r.id, r.n]));
  },

  async activeBranchIds(tx: Transaction): Promise<string[]> {
    const res = await tx.db.execute<{ id: string }>(
      sql`SELECT id::text AS "id" FROM branches WHERE status = 'active' ORDER BY id`,
    );
    return res.rows.map((r) => r.id);
  },

  /** One row per operator who has the set, whatever their status or the branch, oldest first. */
  async holdersOfSet(
    tx: Transaction,
    setId: string,
    query: { readonly afterId?: string; readonly limit: number },
  ): Promise<SetHolderRow[]> {
    const after = query.afterId === undefined ? sql`true` : sql`o.id > ${query.afterId}::uuid`;
    const res = await tx.db.execute<SetHolderRow>(
      sql`SELECT o.id::text AS "operatorId", o.username AS "username",
                 o.display_name AS "displayName", o.status AS "status",
                 bool_or(a.branch_id IS NULL) AS "allBranches",
                 COALESCE(array_agg(a.branch_id::text ORDER BY a.branch_id)
                          FILTER (WHERE a.branch_id IS NOT NULL), ARRAY[]::text[]) AS "branchIds"
          FROM operator_assignments a JOIN operators o ON o.id = a.operator_id
          WHERE a.permission_set_id = ${setId}::uuid AND ${after}
          GROUP BY o.id ORDER BY o.id LIMIT ${query.limit}`,
    );
    return res.rows;
  },

  /** FOR SHARE, ordered by id: an assignment is not made to a branch that is being archived at the same time. */
  async lockBranches(tx: Transaction, ids: readonly string[]): Promise<BranchRow[]> {
    if (ids.length === 0) return [];
    const res = await tx.db.execute<BranchRow>(
      sql`SELECT id::text AS "id", status AS "status" FROM branches
          WHERE id IN (${uuidList(ids)}) ORDER BY id FOR SHARE`,
    );
    return res.rows;
  },

  async countActiveSessions(tx: Transaction, operatorId: string, app?: string): Promise<number> {
    const appFilter = app === undefined ? sql`true` : sql`app = ${app}`;
    const res = await tx.db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM operator_sessions
          WHERE operator_id = ${operatorId}::uuid AND revoked_at IS NULL AND ${appFilter}`,
    );
    return Number(first(res.rows)?.n ?? 0);
  },

  /** Live sessions, newest first. Never selects a token hash. */
  async listSessions(
    tx: Transaction,
    operatorId: string,
    query: {
      readonly after?: { readonly createdAt: string; readonly id: string };
      readonly limit: number;
    },
  ): Promise<(SessionRow & { readonly cursorCreatedAt: string })[]> {
    const after =
      query.after === undefined
        ? sql`true`
        : sql`(s.created_at, s.id) < (${query.after.createdAt}::timestamptz, ${query.after.id}::uuid)`;
    const res = await tx.db.execute<SessionRow & { cursorCreatedAt: string }>(
      sql`SELECT s.id::text AS "id", s.app AS "app", s.device_label AS "deviceLabel",
                 ${ts('s.created_at')} AS "createdAt", ${ts('s.last_used_at')} AS "lastUsedAt",
                 ${ts('s.expires_at')} AS "expiresAt", ${ts('s.absolute_expires_at')} AS "absoluteExpiresAt",
                 ${ts('s.created_at', US)} AS "cursorCreatedAt"
          FROM operator_sessions s
          WHERE s.operator_id = ${operatorId}::uuid AND s.revoked_at IS NULL
            AND s.expires_at > now() AND s.absolute_expires_at > now() AND ${after}
            AND NOT ${idleExpired('s')}
          ORDER BY s.created_at DESC, s.id DESC LIMIT ${query.limit}`,
    );
    return res.rows;
  },

  // ---------------------------------------------------------------- permission sets (P1-18)

  /** One set with its keys, unlocked. Stable for a writer: sets change only under the management lock. */
  async findSet(tx: Transaction, id: string): Promise<SetRow | undefined> {
    const res = await tx.db.execute<SetRow>(
      sql`SELECT s.id::text AS "id", s.name AS "name", s.system_key AS "systemKey", s.version AS "version",
                 ARRAY(SELECT i.permission_key FROM permission_set_items i
                       WHERE i.permission_set_id = s.id ORDER BY i.permission_key) AS "permissions"
          FROM permission_sets s WHERE s.id = ${id}::uuid`,
    );
    return first(res.rows);
  },

  /** FOR UPDATE: waits for an ordinary writer that holds the set FOR SHARE (`loadForUpdateIn`). */
  async lockSetForUpdate(tx: Transaction, id: string): Promise<void> {
    await tx.db.execute(sql`SELECT id FROM permission_sets WHERE id = ${id}::uuid FOR UPDATE`);
  },

  /** Every assignment of the set (archived branches and disabled operators included), by operator. */
  async assignmentsOfSet(tx: Transaction, setId: string): Promise<AssignmentRow[]> {
    const res = await tx.db.execute<AssignmentRow>(
      sql`SELECT a.id::text AS "id", a.operator_id::text AS "operatorId",
                 a.permission_set_id::text AS "permissionSetId", a.branch_id::text AS "branchId"
          FROM operator_assignments a WHERE a.permission_set_id = ${setId}::uuid
          ORDER BY a.operator_id, a.id`,
    );
    return res.rows;
  },

  async setNameTaken(tx: Transaction, name: string, exceptId?: string): Promise<boolean> {
    const except = exceptId === undefined ? sql`true` : sql`id <> ${exceptId}::uuid`;
    const res = await tx.db.execute(
      sql`SELECT 1 FROM permission_sets WHERE lower(name) = lower(${name}) AND ${except}`,
    );
    return res.rows.length > 0;
  },

  async insertSet(tx: Transaction, name: string): Promise<string> {
    const res = await tx.db.execute<{ id: string }>(
      sql`INSERT INTO permission_sets (id, name, version) VALUES (uuidv7(), ${name}, 1)
          RETURNING id::text AS id`,
    );
    const id = first(res.rows)?.id;
    if (id === undefined) throw new Error('The permission set was not inserted');
    return id;
  },

  /** A change of the name or of the keys: the row gets a new version. */
  async updateSet(tx: Transaction, id: string, name: string): Promise<void> {
    await tx.db.execute(
      sql`UPDATE permission_sets SET name = ${name}, version = version + 1 WHERE id = ${id}::uuid`,
    );
  },

  async addSetItems(tx: Transaction, setId: string, keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    const rows = sql.join(
      keys.map((key) => sql`(${setId}::uuid, ${key})`),
      sql`, `,
    );
    await tx.db.execute(
      sql`INSERT INTO permission_set_items (permission_set_id, permission_key) VALUES ${rows}`,
    );
  },

  async removeSetItems(tx: Transaction, setId: string, keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    const list = sql.join(
      keys.map((key) => sql`${key}`),
      sql`, `,
    );
    await tx.db.execute(
      sql`DELETE FROM permission_set_items
          WHERE permission_set_id = ${setId}::uuid AND permission_key IN (${list})`,
    );
  },

  /** Its items go with it (ON DELETE CASCADE); an assignment makes the database refuse. */
  async deleteSet(tx: Transaction, id: string): Promise<void> {
    await tx.db.execute(sql`DELETE FROM permission_sets WHERE id = ${id}::uuid`);
  },
};
