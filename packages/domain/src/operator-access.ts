/**
 * Helpers of operator management that `permissions.ts` does not have (ADR 0017). Who holds, covers
 * and may grant what is in `permissions.ts` (`buildGrants`, `covers`, `canGrantSet`,
 * `canManageOperator`); this file only has the replace-assignments diff and the rule for keys that
 * cannot be held for one branch. It also says what a caller may do, as hints for the screens
 * (ADR 0020); every request is still decided by the rules above.
 */

import {
  OWNER_SYSTEM_KEY,
  canGrantSet,
  canManageOperator,
  type PermissionGrants,
} from './permissions.js';

/** The areas (the part of the key before the dot) that only make sense for the whole organization. */
export const ORGANIZATION_LEVEL_AREAS: readonly string[] = [
  'organization',
  'operators',
  'permission_sets',
];

/** True for a key that cannot be held for one branch only (ADR 0017: operators, permission sets, organization). */
export function isOrganizationLevel(permission: string): boolean {
  const area = permission.split('.')[0] ?? '';
  return ORGANIZATION_LEVEL_AREAS.includes(area);
}

/** Identity of an assignment, for comparing the current list with a new one. */
export function assignmentKey(permissionSetId: string, branchId: string | null): string {
  return `${permissionSetId}@${branchId ?? 'all'}`;
}

/**
 * Splits a replace into what is new, what goes and what stays, so that stable ids of unchanged
 * assignments survive and only the changes are checked.
 */
export function diffAssignments<
  C extends { permissionSetId: string; branchId: string | null },
  W extends { permissionSetId: string; branchId: string | null },
>(current: readonly C[], wanted: readonly W[]): { added: W[]; removed: C[]; kept: C[] } {
  const wantedKeys = new Set(wanted.map((w) => assignmentKey(w.permissionSetId, w.branchId)));
  const currentKeys = new Set(current.map((c) => assignmentKey(c.permissionSetId, c.branchId)));
  return {
    added: wanted.filter((w) => !currentKeys.has(assignmentKey(w.permissionSetId, w.branchId))),
    removed: current.filter((c) => !wantedKeys.has(assignmentKey(c.permissionSetId, c.branchId))),
    kept: current.filter((c) => wantedKeys.has(assignmentKey(c.permissionSetId, c.branchId))),
  };
}

/** One flag per action on an operator; the same names as the contract's `OperatorCallerAccess`. */
export interface OperatorCallerAccess {
  readonly rename: boolean;
  readonly reset: boolean;
  readonly changeStatus: boolean;
  readonly replaceAssignments: boolean;
  readonly revokeSessions: boolean;
  readonly unlockLogin: boolean;
}

/**
 * What the caller may do to the target, from the permissions of both and not from the state of the
 * target. All false without a caller or without `operators.manage` for all branches. Renaming and
 * ending sessions are also allowed on the own account; unlocking a login is for owners, never on
 * the own account. Both ids must be the canonical ids of the database rows.
 */
export function operatorCallerAccess(
  caller: PermissionGrants | undefined,
  target: PermissionGrants,
  ids: { readonly callerId: string; readonly targetId: string },
): OperatorCallerAccess {
  const manages = caller !== undefined && caller.orgWide.has('operators.manage');
  const self = ids.callerId.toLowerCase() === ids.targetId.toLowerCase();
  const other = manages && canManageOperator(caller, target, ids);
  const otherOrSelf = other || (manages && self);
  return {
    rename: otherOrSelf,
    reset: other,
    changeStatus: other,
    replaceAssignments: other,
    revokeSessions: otherOrSelf,
    unlockLogin: manages && caller.isOwner && !self,
  };
}

export interface PermissionSetCallerAccess {
  readonly grantAllBranches: boolean;
  readonly grantBranchIds: string[];
}

/**
 * Where the caller may give or take away a set (the grant rule of replacing assignments). The Owner
 * set and a set with an organization-level key cannot be given for one branch, so their branch list
 * is empty. Both empty without `operators.manage`.
 */
export function permissionSetCallerAccess(
  caller: PermissionGrants | undefined,
  set: { readonly systemKey: string | null; readonly keys: readonly string[] },
  activeBranchIds: readonly string[],
): PermissionSetCallerAccess {
  if (caller === undefined || !caller.orgWide.has('operators.manage')) {
    return { grantAllBranches: false, grantBranchIds: [] };
  }
  const allBranchesOnly = set.systemKey === OWNER_SYSTEM_KEY || set.keys.some(isOrganizationLevel);
  return {
    grantAllBranches: canGrantSet(caller, set, null),
    grantBranchIds: allBranchesOnly
      ? []
      : activeBranchIds.filter((branchId) => canGrantSet(caller, set, branchId)),
  };
}
