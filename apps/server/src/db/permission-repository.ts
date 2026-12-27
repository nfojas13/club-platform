import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Transaction } from './database.js';
import { idleExpired } from './idle-session.js';
import { branches } from './schema/organization.js';
import { operatorSessions } from './schema/sessions.js';
import {
  operatorAssignments,
  operators,
  permissionSetItems,
  permissionSets,
} from './schema/operators.js';

export interface AssignmentRecord {
  /** Null means all branches. */
  readonly branchId: string | null;
  readonly systemKey: string | null;
  readonly keys: readonly string[];
}

export interface OperatorAccessRecord {
  /** The canonical id of the database row (lower-case, hyphenated), whatever form was asked for. */
  readonly id: string;
  readonly status: string;
  readonly authVersion: number;
  readonly mustChangePassword: boolean;
  /** The temporary password's deadline has passed (judged by the database clock). */
  readonly temporaryPasswordExpired: boolean;
  /** Assignments of archived branches are left out: they grant nothing (ADR 0017). */
  readonly assignments: readonly AssignmentRecord[];
  /** Only when a session id was asked for: whether that session of this operator is live. */
  readonly sessionLive?: boolean;
  /** The session is not live only because it is past the idle limit: it is to be ended. */
  readonly sessionIdle?: boolean;
}

export interface TargetOperatorRecord {
  /** The canonical id of the database row. Compare ids only in this form. */
  readonly id: string;
  readonly status: string;
  readonly authVersion: number;
  /** Every assignment, archived branches included, whatever the operator's status. */
  readonly assignments: readonly AssignmentRecord[];
}

export interface PermissionSetRecord {
  readonly id: string;
  readonly systemKey: string | null;
  readonly keys: readonly string[];
}

/**
 * Locks permission-set rows FOR SHARE in ONE statement, ordered by id (a fixed order, so two
 * lockers cannot deadlock on each other). The items are read by a LATER statement: under READ
 * COMMITTED that statement has a fresh snapshot, so it sees what a set editor committed while this
 * one waited for the editor's lock. Reading the items in the same statement would return the rows
 * as they were when the statement began, i.e. the old keys.
 */
async function lockSetsShared(tx: Transaction, setIds: readonly string[]): Promise<void> {
  if (setIds.length === 0) return;
  await tx.db
    .select({ id: permissionSets.id })
    .from(permissionSets)
    .where(inArray(permissionSets.id, [...setIds]))
    .orderBy(asc(permissionSets.id))
    .for('share');
}

async function readKeys(
  tx: Transaction,
  setIds: readonly string[],
): Promise<Map<string, string[]>> {
  const keys = new Map<string, string[]>();
  if (setIds.length === 0) return keys;
  const rows = await tx.db
    .select({ setId: permissionSetItems.permissionSetId, key: permissionSetItems.permissionKey })
    .from(permissionSetItems)
    .where(inArray(permissionSetItems.permissionSetId, [...setIds]));
  for (const row of rows) {
    const list = keys.get(row.setId) ?? [];
    list.push(row.key);
    keys.set(row.setId, list);
  }
  return keys;
}

/** Statement 1 of 3: which sets the operator holds, where. Statements 2 and 3 lock and read them. */
async function readAssignments(
  tx: Transaction,
  operatorId: string,
  includeArchived: boolean,
): Promise<
  { assignmentId: string; branchId: string | null; setId: string; systemKey: string | null }[]
> {
  const rows = tx.db
    .select({
      assignmentId: operatorAssignments.id,
      branchId: operatorAssignments.branchId,
      setId: operatorAssignments.permissionSetId,
      systemKey: permissionSets.systemKey,
    })
    .from(operatorAssignments)
    .innerJoin(permissionSets, eq(permissionSets.id, operatorAssignments.permissionSetId))
    .leftJoin(branches, eq(branches.id, operatorAssignments.branchId));
  return rows.where(
    and(
      eq(operatorAssignments.operatorId, operatorId),
      includeArchived
        ? undefined
        : or(isNull(operatorAssignments.branchId), eq(branches.status, 'active')),
    ),
  );
}

async function assignmentRecords(
  tx: Transaction,
  operatorId: string,
  options: { includeArchived: boolean; lockSets: boolean },
): Promise<AssignmentRecord[]> {
  const assignments = await readAssignments(tx, operatorId, options.includeArchived);
  const setIds = [...new Set(assignments.map((a) => a.setId))];
  if (options.lockSets) await lockSetsShared(tx, setIds);
  const keys = await readKeys(tx, setIds);
  return assignments.map((a) => ({
    branchId: a.branchId,
    systemKey: a.systemKey,
    keys: keys.get(a.setId) ?? [],
  }));
}

/** Operator management writes must run READ COMMITTED: a fixed snapshot would hide committed edits. */
async function assertReadCommitted(tx: Transaction): Promise<void> {
  const result = await tx.db.execute(sql`SELECT current_setting('transaction_isolation') AS level`);
  const level = (result.rows[0] as { level?: string } | undefined)?.level;
  if (level !== 'read committed') {
    throw new Error('operator management writes need a READ COMMITTED transaction');
  }
}

/** Read-only: what an operator may do is read here on every request, and changed by the operators API. */
export const permissionRepository = {
  /**
   * Undefined when the operator does not exist. With `sessionId`, `sessionLive` says whether that
   * session of this operator is not revoked, not past its sliding or absolute expiry and not
   * idle-expired (ADR 0021).
   *
   * Without `lockForWrite` (the guard), everything is read in the caller's snapshot. With it (a
   * write; READ COMMITTED required, checked), statements run in this order: the operator row FOR
   * SHARE; the assignments; the held permission-set rows FOR SHARE (own statement); then the items.
   */
  async loadOperatorAccess(
    tx: Transaction,
    operatorId: string,
    sessionId?: string,
    options: { readonly lockForWrite?: boolean } = {},
  ): Promise<OperatorAccessRecord | undefined> {
    const lock = options.lockForWrite === true;
    if (lock) await assertReadCommitted(tx);
    const operatorQuery = tx.db
      .select({
        id: operators.id,
        status: operators.status,
        authVersion: operators.authVersion,
        mustChangePassword: operators.mustChangePassword,
        expired: sql<boolean>`coalesce(${operators.mustChangeBy} <= now(), false)`,
      })
      .from(operators)
      .where(eq(operators.id, operatorId));
    const [operator] = await (lock ? operatorQuery.for('share') : operatorQuery);
    if (operator === undefined) return undefined;
    // Assignments of an operator change only under FOR UPDATE on that operator's row (the
    // application role may not lock assignment rows itself: it has no UPDATE right on them).
    const assignments = await assignmentRecords(tx, operator.id, {
      includeArchived: false,
      lockSets: lock,
    });
    let sessionLive: boolean | undefined;
    let sessionIdle = false;
    if (sessionId !== undefined) {
      const [session] = await tx.db
        .select({
          live: sql<boolean>`(${operatorSessions.revokedAt} IS NULL AND ${operatorSessions.expiresAt} > now() AND ${operatorSessions.absoluteExpiresAt} > now())`,
          idle: sql<boolean>`${idleExpired('operator_sessions')}`,
        })
        .from(operatorSessions)
        .where(
          and(eq(operatorSessions.id, sessionId), eq(operatorSessions.operatorId, operator.id)),
        );
      sessionIdle = session?.live === true && session.idle;
      sessionLive = session?.live === true && !session.idle;
    }
    return {
      id: operator.id,
      status: operator.status,
      authVersion: operator.authVersion,
      mustChangePassword: operator.mustChangePassword,
      temporaryPasswordExpired: operator.expired,
      assignments,
      ...(sessionLive === undefined ? {} : { sessionLive }),
      ...(sessionIdle ? { sessionIdle } : {}),
    };
  },
};

/** For the writer of operator management (READ COMMITTED required, checked). */
export const targetOperatorRepository = {
  /**
   * The target of an operator change: the operator row FOR UPDATE; the assignments (a disabled
   * operator and archived branches included); the target's permission-set rows FOR SHARE in their
   * own statement (so a concurrent set edit that widens them is waited for); then the items.
   * Undefined only when the operator does not exist: the caller must treat that as an error, never
   * as "no rights".
   */
  async loadTargetOperator(
    tx: Transaction,
    operatorId: string,
  ): Promise<TargetOperatorRecord | undefined> {
    await assertReadCommitted(tx);
    const [operator] = await tx.db
      .select({ id: operators.id, status: operators.status, authVersion: operators.authVersion })
      .from(operators)
      .where(eq(operators.id, operatorId))
      .for('update');
    if (operator === undefined) return undefined;
    const assignments = await assignmentRecords(tx, operator.id, {
      includeArchived: true,
      lockSets: true,
    });
    return { ...operator, assignments };
  },
};

/** For the writer that assigns or edits sets (READ COMMITTED required, checked). */
export const permissionSetRepository = {
  /**
   * Locks the sets FOR SHARE (own statement, ordered by id) and then reads their items, so an
   * assigner sees the keys a concurrent editor committed, or waits for the editor. A set that does
   * not exist is missing from the result: the caller must treat that as an error.
   */
  async loadSetsForGrant(
    tx: Transaction,
    setIds: readonly string[],
  ): Promise<PermissionSetRecord[]> {
    await assertReadCommitted(tx);
    const ids = [...new Set(setIds)];
    await lockSetsShared(tx, ids);
    const sets =
      ids.length === 0
        ? []
        : await tx.db
            .select({ id: permissionSets.id, systemKey: permissionSets.systemKey })
            .from(permissionSets)
            .where(inArray(permissionSets.id, ids));
    const keys = await readKeys(tx, ids);
    return sets.map((s) => ({ ...s, keys: keys.get(s.id) ?? [] }));
  },
};
