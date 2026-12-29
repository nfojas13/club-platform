import { and, desc, eq, gte, inArray, lt, or, sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './database.js';
import { auditLog } from './schema/audit.js';

export interface AuditInsert {
  readonly id: string;
  readonly actorType: 'operator' | 'customer' | 'device' | 'system';
  readonly actorId: string | null;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly branchId: string | null;
  readonly app: string;
  readonly deviceId: string | null;
  readonly changes: Record<string, unknown>;
  readonly reason: string | null;
  readonly occurredAt: Date;
}

export interface AuditSearch {
  readonly actorId?: string;
  readonly action?: string;
  readonly entityType?: string;
  readonly entityId?: string;
  readonly branchId?: string;
  /** Only rows of these branches (and no row without a branch). Leave out for every row. */
  readonly branchIds?: readonly string[];
  /** Microsecond UTC timestamp, inclusive. */
  readonly from?: string;
  /** Exclusive. */
  readonly to?: string;
  /** Keyset position: the rows after (older than) this one. */
  readonly after?: { readonly occurredAt: string; readonly id: string };
  readonly limit: number;
}

export interface AuditRow {
  readonly id: string;
  readonly actorType: string;
  readonly actorId: string | null;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly branchId: string | null;
  readonly app: string;
  readonly deviceId: string | null;
  readonly changes: Record<string, unknown>;
  readonly reason: string | null;
  /** `YYYY-MM-DDTHH:MM:SS.uuuuuuZ`, always six digits, so a cursor loses nothing. */
  readonly occurredAt: string;
}

const OCCURRED_AT_TEXT = sql<string>`to_char(${auditLog.occurredAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const asTimestamp = (value: string): SQL => sql`${value}::timestamptz`;

/**
 * The only code that reads or writes `audit_log`. The table is append-only: there is no update
 * and no delete, here or for the application role.
 */
export const auditRepository = {
  /** Inside the caller's transaction, so the entry stays or goes with the change it describes. */
  async insert(tx: Transaction, row: AuditInsert): Promise<void> {
    await tx.db.insert(auditLog).values({ ...row });
  },

  /** Newest first, ties broken by id, so that a page boundary is never ambiguous. */
  async search(tx: Transaction, search: AuditSearch): Promise<AuditRow[]> {
    if (search.branchIds?.length === 0) return [];
    // Filters such as action have no index, so a broad search can be slow. A few seconds at most.
    await tx.db.execute(sql`SET LOCAL statement_timeout = 5000`);
    const conditions: (SQL | undefined)[] = [
      search.actorId === undefined ? undefined : eq(auditLog.actorId, search.actorId),
      search.action === undefined ? undefined : eq(auditLog.action, search.action),
      search.entityType === undefined ? undefined : eq(auditLog.entityType, search.entityType),
      search.entityId === undefined ? undefined : eq(auditLog.entityId, search.entityId),
      search.branchId === undefined ? undefined : eq(auditLog.branchId, search.branchId),
      search.branchIds === undefined
        ? undefined
        : inArray(auditLog.branchId, [...search.branchIds]),
      search.from === undefined ? undefined : gte(auditLog.occurredAt, asTimestamp(search.from)),
      search.to === undefined ? undefined : lt(auditLog.occurredAt, asTimestamp(search.to)),
      search.after === undefined
        ? undefined
        : or(
            lt(auditLog.occurredAt, asTimestamp(search.after.occurredAt)),
            and(
              eq(auditLog.occurredAt, asTimestamp(search.after.occurredAt)),
              lt(auditLog.id, search.after.id),
            ),
          ),
    ];
    const rows = await tx.db
      .select({
        id: auditLog.id,
        actorType: auditLog.actorType,
        actorId: auditLog.actorId,
        action: auditLog.action,
        entityType: auditLog.entityType,
        entityId: auditLog.entityId,
        branchId: auditLog.branchId,
        app: auditLog.app,
        deviceId: auditLog.deviceId,
        changes: auditLog.changes,
        reason: auditLog.reason,
        occurredAt: OCCURRED_AT_TEXT,
      })
      .from(auditLog)
      .where(and(...conditions))
      .orderBy(desc(auditLog.occurredAt), desc(auditLog.id))
      .limit(search.limit);
    return rows.map((row) => ({ ...row, changes: row.changes as Record<string, unknown> }));
  },
};
