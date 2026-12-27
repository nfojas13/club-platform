import { PERMISSION_KEYS } from '@club/contracts';
import {
  OWNER_SYSTEM_KEY,
  buildGrants,
  isOwnerOnly,
  operatorCallerAccess,
  permissionSetCallerAccess,
  type OperatorCallerAccess,
  type PermissionSetCallerAccess,
} from '@club/domain';
import type { PermissionService } from '../../auth/permissions/index.js';
import type { Transaction } from '../../db/index.js';
import {
  operatorAdminRepository as repo,
  type SetRow,
} from '../../db/operator-admin-repository.js';

/**
 * The hints of an answer (ADR 0020): `callerAccess` of operators and permission sets, and
 * `operatorCount` of sets. They describe the caller and the moment, not the record, and are never
 * audited. An idempotent replay computes them again: the stored first response of a create or keyed
 * change holds `callerAccess`, which the replay overwrites, and never `operatorCount`. A page costs
 * a fixed number of queries: one read of the caller, then one query per kind of row for the whole
 * page. Every request is still decided by the guard and under the management lock.
 */

const CATALOGUE: ReadonlySet<string> = new Set(PERMISSION_KEYS);

export interface PermissionSetView {
  readonly id: string;
  readonly name: string;
  readonly systemKey?: string;
  readonly permissions: string[];
  readonly version: number;
  readonly callerAccess?: PermissionSetCallerAccess;
  /** Only for a caller with `operators.view`; absent means unknown, never zero. */
  readonly operatorCount?: number;
}

/** A set as the API shows it. The Owner set has no stored keys: every key but the owner-only ones. */
export function setView(row: SetRow): PermissionSetView {
  return {
    id: row.id,
    name: row.name,
    ...(row.systemKey === null ? {} : { systemKey: row.systemKey }),
    permissions:
      row.systemKey === OWNER_SYSTEM_KEY
        ? PERMISSION_KEYS.filter((key) => !isOwnerOnly(key))
        : [...row.permissions],
    version: row.version,
  };
}

/** Adds what belongs to this caller and this moment: `callerAccess` and `operatorCount`. */
export async function withSetAccess(
  tx: Transaction,
  permissions: PermissionService,
  callerId: string,
  sets: readonly PermissionSetView[],
): Promise<PermissionSetView[]> {
  const snapshot = await permissions.loadIn(tx, callerId);
  const caller = snapshot?.grants;
  const branchIds = await repo.activeBranchIds(tx);
  // The permission of `GET /permission-sets/{id}/operators`, which lists the same operators.
  const counts =
    snapshot?.has('operators.view', null) === true
      ? await repo.holderCounts(
          tx,
          sets.map((set) => set.id),
        )
      : undefined;
  return sets.map((set) => ({
    ...set,
    callerAccess: permissionSetCallerAccess(
      caller,
      { systemKey: set.systemKey ?? null, keys: set.permissions },
      branchIds,
    ),
    ...(counts === undefined ? {} : { operatorCount: counts.get(set.id) ?? 0 }),
  }));
}

export async function withOperatorAccess<
  T extends {
    readonly id: string;
    readonly assignments: readonly {
      readonly permissionSetId: string;
      readonly branchId?: string;
    }[];
  },
>(
  tx: Transaction,
  permissions: PermissionService,
  callerId: string,
  operators: readonly T[],
): Promise<(T & { readonly callerAccess: OperatorCallerAccess })[]> {
  const caller = await permissions.loadIn(tx, callerId);
  const sets = new Map(
    (
      await repo.setsByIds(tx, [
        ...new Set(operators.flatMap((o) => o.assignments.map((a) => a.permissionSetId))),
      ])
    ).map((s) => [s.id, s]),
  );
  return operators.map((operator) => {
    // Every assignment of the target, archived branches included, as the target rule reads it.
    const target = buildGrants(
      CATALOGUE,
      operator.assignments.map((a) => {
        const set = sets.get(a.permissionSetId);
        return {
          branchId: a.branchId ?? null,
          systemKey: set?.systemKey ?? null,
          keys: set?.permissions ?? [],
        };
      }),
    );
    return {
      ...operator,
      callerAccess: operatorCallerAccess(caller?.grants, target, {
        // The canonical id of the row, so that "self" does not depend on how it was written.
        callerId: caller?.operatorId ?? callerId,
        targetId: operator.id,
      }),
    };
  });
}
