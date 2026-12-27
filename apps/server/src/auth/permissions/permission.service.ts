import { Inject, Injectable, Optional } from '@nestjs/common';
import { PERMISSION_KEYS, type PermissionKey } from '@club/contracts';
import {
  branchesWithPermission,
  buildGrants,
  hasPermission,
  holdsPermissionAnywhere,
  type BranchScope,
  type PermissionGrants,
} from '@club/domain';
import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';
import {
  Database,
  permissionRepository,
  permissionSetRepository,
  targetOperatorRepository,
  type PermissionSetRecord,
  type Transaction,
} from '../../db/index.js';
import type { OperatorAccessRecord } from '../../db/index.js';
import type { AuthenticatedPrincipal } from './principal.js';

/**
 * The operator an operator-management write is aimed at does not exist. It is the same 404 as a
 * record that cannot be seen, and must never be read as "no rights".
 */
export class TargetOperatorNotFoundError extends ProblemException {
  constructor() {
    super(404, ProblemCodes.notFound);
  }
}

/** The target of a change: grants of every assignment (archived branches included), any status. */
export interface TargetOperator {
  /** The canonical id of the database row (lower-case, hyphenated), not the text that was asked for. */
  readonly operatorId: string;
  readonly status: string;
  readonly authVersion: number;
  readonly grants: PermissionGrants;
}

const CATALOGUE: ReadonlySet<string> = new Set(PERMISSION_KEYS);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertKnown(key: string): void {
  // A key the evaluator does not know would silently deny; a typo should fail loudly in tests.
  if (!CATALOGUE.has(key)) throw new TypeError(`Unknown permission key "${key}"`);
}

/** What one operator may do, read from the database for one request. */
export class PermissionSnapshot {
  constructor(
    readonly operatorId: string,
    /** What the operator holds, for the subset and escalation rules of `@club/domain`. */
    readonly grants: PermissionGrants,
    readonly password: { readonly changeRequired: boolean; readonly expired: boolean } = {
      changeRequired: false,
      expired: false,
    },
  ) {}

  get isOwner(): boolean {
    return this.grants.isOwner;
  }

  /** `branchId` null asks for an all-branches assignment. */
  has(key: PermissionKey, branchId: string | null): boolean {
    assertKnown(key);
    return hasPermission(this.grants, key, branchId);
  }

  holdsAnywhere(key: PermissionKey): boolean {
    assertKnown(key);
    return holdsPermissionAnywhere(this.grants, key);
  }

  /**
   * For list filtering: `all` (every branch, archived and later ones included; the list applies the
   * status filter of its contract, and none means all statuses), or the branches that hold the key,
   * which are active ones only, since an assignment of an archived branch grants nothing.
   */
  branchesFor(key: PermissionKey): BranchScope {
    assertKnown(key);
    return branchesWithPermission(this.grants, key);
  }
}

/** What must still be true of the caller's token for a snapshot to exist. */
export interface AccessCheck {
  readonly authVersion?: number;
  readonly sessionId?: string;
}

/**
 * Reads permissions from PostgreSQL on every call. There is deliberately no cache, so staleness is
 * zero: removing a permission, revoking an assignment, ending a session or disabling an operator
 * takes effect on the next request. One request costs three indexed reads in one snapshot. A cache
 * would need its own invalidation proof; add one only if measurements demand it.
 */
@Injectable()
export class PermissionService {
  #endIdle: ((sessionId: string) => Promise<void>) | undefined;

  constructor(@Optional() @Inject(Database) private readonly database?: Database) {}

  /** False when the process has no database: the guard then denies everything but public routes. */
  get available(): boolean {
    return this.database !== undefined;
  }

  /**
   * The session module registers how an idle-expired session is ended (ADR 0021). It must not
   * throw. Without it the session is refused all the same.
   */
  onIdleSession(end: (sessionId: string) => Promise<void>): void {
    this.#endIdle = end;
  }

  /**
   * The snapshot of an active operator, or undefined when the operator is missing or disabled, or
   * a given `authVersion` or `sessionId` does not match (older token; session revoked or expired).
   * An idle-expired session is also ended here, in a transaction of its own; the reads inside a
   * caller's transaction (`loadIn`, `loadForUpdateIn`) only treat it as not live.
   */
  async load(operatorId: string, check: AccessCheck = {}): Promise<PermissionSnapshot | undefined> {
    if (this.database === undefined) throw new Error('PermissionService needs the database');
    const record = await this.database.withTransaction(
      { isolation: 'repeatable read', readOnly: true },
      (tx) => permissionRepository.loadOperatorAccess(tx, operatorId, check.sessionId),
    );
    if (record?.sessionIdle === true && check.sessionId !== undefined) {
      await this.#endIdle?.(check.sessionId);
    }
    return PermissionService.snapshotOf(operatorId, record, check);
  }

  /**
   * The same, inside the caller's own transaction, for READS only. It takes no lock, so a
   * permission can be removed while the caller still acts on the answer. A write uses
   * `loadForUpdateIn` (and `loadTargetGrantsIn` for the operator it changes).
   */
  async loadIn(
    tx: Transaction,
    operatorId: string,
    check: AccessCheck = {},
  ): Promise<PermissionSnapshot | undefined> {
    const record = await permissionRepository.loadOperatorAccess(tx, operatorId, check.sessionId);
    return PermissionService.snapshotOf(operatorId, record, check);
  }

  /**
   * For a WRITE: like `loadIn`, but takes FOR SHARE on the caller's operator row and then, in a
   * statement of their own, on the permission sets they hold; the items are read after that. Run it
   * FIRST in the transaction, which must be READ COMMITTED (refused otherwise): a fixed snapshot
   * would show keys that an editor has already removed. Every mutator takes FOR UPDATE on the row
   * it changes before changing it (operator row for assignments, status and password; set row for
   * set edits and deletes). A concurrent change then waits for this transaction, or, if it committed
   * first, is seen here. Waiting can end in a deadlock (40P01) when two writers each hold a share lock
   * and want the update lock; `withTransaction` retries those, and on the retry the loser sees the
   * winner's change. This is not a serialization failure: lock-only mutators do not raise 40001.
   */
  async loadForUpdateIn(
    tx: Transaction,
    operatorId: string,
    check: AccessCheck = {},
  ): Promise<PermissionSnapshot | undefined> {
    const record = await permissionRepository.loadOperatorAccess(tx, operatorId, check.sessionId, {
      lockForWrite: true,
    });
    return PermissionService.snapshotOf(operatorId, record, check);
  }

  /**
   * The target of an operator change, for the writer. Locks the target row FOR UPDATE, includes a
   * disabled operator and assignments of archived branches, and throws when the target does not
   * exist. Call it after `loadForUpdateIn` for the caller (lock order: the caller first, then the
   * target).
   */
  async loadTargetGrantsIn(tx: Transaction, operatorId: string): Promise<TargetOperator> {
    const record = await targetOperatorRepository.loadTargetOperator(tx, operatorId);
    if (record === undefined) throw new TargetOperatorNotFoundError();
    return {
      operatorId: record.id,
      status: record.status,
      authVersion: record.authVersion,
      grants: buildGrants(CATALOGUE, record.assignments),
    };
  }

  /**
   * The sets that are about to be granted, for the assigner: locked FOR SHARE in their own
   * statement, items read after. An assigner then sees the keys a concurrent editor committed, or
   * waits for the editor. A set that does not exist is missing from the result; refuse then.
   */
  loadSetsForGrantIn(tx: Transaction, setIds: readonly string[]): Promise<PermissionSetRecord[]> {
    return permissionSetRepository.loadSetsForGrant(tx, setIds);
  }

  /** Requires an integer `authVersion` and a session id: a principal without them has no access. */
  loadFor(principal: AuthenticatedPrincipal): Promise<PermissionSnapshot | undefined> {
    const { operatorId, sessionId, authVersion } = principal;
    if (!Number.isInteger(authVersion) || !UUID.test(sessionId) || !UUID.test(operatorId)) {
      return Promise.resolve(undefined);
    }
    return this.load(operatorId, { authVersion, sessionId });
  }

  /** False for a disabled or unknown operator. Prefer the snapshot on the request when there is one. */
  async has(operatorId: string, key: PermissionKey, branchId: string | null): Promise<boolean> {
    return (await this.load(operatorId))?.has(key, branchId) ?? false;
  }

  /** Nothing for a disabled or unknown operator. */
  async branchesFor(operatorId: string, key: PermissionKey): Promise<BranchScope> {
    return (await this.load(operatorId))?.branchesFor(key) ?? { all: false, branchIds: [] };
  }

  private static snapshotOf(
    operatorId: string,
    record: OperatorAccessRecord | undefined,
    check: AccessCheck,
  ): PermissionSnapshot | undefined {
    if (record?.status !== 'active') return undefined;
    if (check.authVersion !== undefined && record.authVersion !== check.authVersion) {
      return undefined;
    }
    if (check.sessionId !== undefined && record.sessionLive !== true) return undefined;
    // The id of the database row, so that comparing ids never depends on how the caller wrote it.
    return new PermissionSnapshot(record.id, buildGrants(CATALOGUE, record.assignments), {
      changeRequired: record.mustChangePassword,
      expired: record.temporaryPasswordExpired,
    });
  }
}
