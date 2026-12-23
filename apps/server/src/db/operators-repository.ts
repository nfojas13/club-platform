import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './database.js';

/**
 * The only SQL of the operators API (P1-17). No method updates a column the database does not
 * allow the application role to change; `auth_version` and the revocation of sessions on a
 * disable or a password change are done by triggers (ADR 0018). Every method takes the caller's
 * transaction.
 */

export type OperatorRow = {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  readonly status: 'active' | 'disabled';
  readonly mustChangePassword: boolean;
  /** UTC, `YYYY-MM-DDTHH:MM:SS.mmmZ`; null when the password is not a temporary one. */
  readonly mustChangeBy: string | null;
  readonly version: number;
};

export type AssignmentRow = {
  readonly id: string;
  readonly operatorId: string;
  readonly permissionSetId: string;
  /** Null: all branches. */
  readonly branchId: string | null;
};

/** One assignment with the keys of its set (the Owner set has none stored: `systemKey` is `owner`). */
export type GrantRow = {
  readonly assignmentId: string;
  readonly permissionSetId: string;
  readonly systemKey: string | null;
  readonly branchId: string | null;
  readonly permissions: readonly string[];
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
  ${ts('o.must_change_by')} AS "mustChangeBy", o.version AS "version"`;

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

export const operatorsRepository = {
  /**
   * The one lock of everything that decides who may do what to whom: disabling, resetting,
   * renaming, assigning and creating operators, and (P1-18) editing and deleting permission sets.
   * It is a row lock on the Owner set, which always exists and which nothing else updates (the
   * system-row guard refuses it), taken as FOR NO KEY UPDATE so that foreign-key checks on that row
   * do not wait for it. Take it first and keep it until the transaction ends. The checks that
   * follow read the database again under the lock, never a cache or an earlier read.
   */
  async lockSecurity(tx: Transaction): Promise<void> {
    const res = await tx.db.execute<{ id: string }>(
      sql`SELECT id::text AS id FROM permission_sets WHERE system_key = 'owner' FOR NO KEY UPDATE`,
    );
    if (res.rows.length !== 1) throw new Error('The Owner permission set is missing');
  },

  async find(tx: Transaction, id: string, lock = false): Promise<OperatorRow | undefined> {
    const res = await tx.db.execute<OperatorRow>(
      lock
        ? sql`SELECT ${OPERATOR_COLUMNS} FROM operators o WHERE o.id = ${id}::uuid FOR UPDATE`
        : sql`SELECT ${OPERATOR_COLUMNS} FROM operators o WHERE o.id = ${id}::uuid`,
    );
    return first(res.rows);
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

  /**
   * What an operator holds now: the assignments of branches that are active (an archived branch
   * grants nothing, ADR 0017) with the keys of each set.
   */
  async grantsOf(tx: Transaction, operatorId: string): Promise<GrantRow[]> {
    const res = await tx.db.execute<GrantRow>(
      sql`SELECT a.id::text AS "assignmentId", a.permission_set_id::text AS "permissionSetId",
                 s.system_key AS "systemKey", a.branch_id::text AS "branchId",
                 COALESCE(array_agg(i.permission_key) FILTER (WHERE i.permission_key IS NOT NULL),
                          ARRAY[]::text[]) AS "permissions"
          FROM operator_assignments a
          JOIN permission_sets s ON s.id = a.permission_set_id
          LEFT JOIN permission_set_items i ON i.permission_set_id = s.id
          LEFT JOIN branches b ON b.id = a.branch_id
          WHERE a.operator_id = ${operatorId}::uuid AND (a.branch_id IS NULL OR b.status = 'active')
          GROUP BY a.id, s.id
          ORDER BY a.id`,
    );
    return res.rows;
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

  /** Keys per set; the Owner set (a system set) has no stored keys. */
  async setsByIds(tx: Transaction, ids: readonly string[]): Promise<SetRow[]> {
    if (ids.length === 0) return [];
    const res = await tx.db.execute<SetRow>(
      sql`SELECT s.id::text AS "id", s.name AS "name", s.system_key AS "systemKey", s.version AS "version",
                 COALESCE(array_agg(i.permission_key ORDER BY i.permission_key)
                          FILTER (WHERE i.permission_key IS NOT NULL), ARRAY[]::text[]) AS "permissions"
          FROM permission_sets s LEFT JOIN permission_set_items i ON i.permission_set_id = s.id
          WHERE s.id IN (${uuidList(ids)}) GROUP BY s.id ORDER BY s.id`,
    );
    return res.rows;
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

  async branchesByIds(tx: Transaction, ids: readonly string[]): Promise<BranchRow[]> {
    if (ids.length === 0) return [];
    const res = await tx.db.execute<BranchRow>(
      sql`SELECT id::text AS "id", status AS "status" FROM branches WHERE id IN (${uuidList(ids)})`,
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

  /** Ends the live sessions (of one app when given). Returns how many. A revoked row is never touched again. */
  async revokeSessions(
    tx: Transaction,
    operatorId: string,
    reason: string,
    app?: string,
  ): Promise<number> {
    const appFilter = app === undefined ? sql`true` : sql`app = ${app}`;
    const res = await tx.db.execute<{ id: string }>(
      sql`UPDATE operator_sessions SET revoked_at = now(), revoked_reason = ${reason}
          WHERE operator_id = ${operatorId}::uuid AND revoked_at IS NULL AND ${appFilter}
          RETURNING id::text AS id`,
    );
    return res.rows.length;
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
          ORDER BY s.created_at DESC, s.id DESC LIMIT ${query.limit}`,
    );
    return res.rows;
  },
};
