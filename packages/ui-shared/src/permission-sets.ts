// Editing rules of permission sets, shared by web and mobile. They only keep the screen from
// offering what the server always refuses: the server checks everything again.
import type { PermissionGrant, PermissionKey } from '@club/contracts';
import { z } from 'zod';
import { allBranchesOnly, renameOperatorSchema } from './operator-schemas.js';
import { can } from './permissions.js';

/** The same rule as for a display name: trimmed, 1 to 100 characters, no control characters. */
export const permissionSetNameSchema = z.object({
  name: renameOperatorSchema.shape.displayName,
});

/** What the operator asked to change, kept apart from the list they started from. */
export interface PermissionChanges {
  readonly added: readonly string[];
  readonly removed: readonly string[];
}

export const NO_CHANGES: PermissionChanges = { added: [], removed: [] };

export function togglePermission(
  changes: PermissionChanges,
  saved: readonly string[],
  key: string,
  wanted: boolean,
): PermissionChanges {
  const added = changes.added.filter((other) => other !== key);
  const removed = changes.removed.filter((other) => other !== key);
  if (wanted && !saved.includes(key)) added.push(key);
  if (!wanted && saved.includes(key)) removed.push(key);
  return { added, removed };
}

/**
 * The changes applied to the latest saved list: what someone else removed stays removed, and what
 * they added stays. `added` and `removed` of the answer are only what really differs from `saved`.
 */
export function applyPermissionChanges(saved: readonly string[], changes: PermissionChanges) {
  const added = changes.added.filter((key) => !saved.includes(key)).sort();
  const removed = saved.filter((key) => changes.removed.includes(key)).sort();
  return { keys: [...saved.filter((key) => !removed.includes(key)), ...added], added, removed };
}

/** Only for all branches, or not given by this operator at all. */
export function holdsForAllBranches(
  grants: readonly PermissionGrant[],
  key: string,
): key is PermissionKey {
  return can(grants, key as PermissionKey, 'organization');
}

export type PermissionLock = 'not_held' | 'single_branch_use';

/** Why the server would refuse to add this permission to a set. */
export function permissionLock(
  grants: readonly PermissionGrant[],
  key: string,
  /** Someone has the set for one branch only. */
  singleBranchUse: boolean,
): PermissionLock | undefined {
  if (!holdsForAllBranches(grants, key)) return 'not_held';
  if (singleBranchUse && allBranchesOnly({ permissions: [key] })) return 'single_branch_use';
  return undefined;
}

export interface SetUser<T> {
  readonly operator: T;
  /** One entry per assignment of the set; undefined means all branches. */
  readonly branchIds: readonly (string | undefined)[];
}

/** Who has the set, from the assignments of every operator. */
export function permissionSetUsers<
  T extends { assignments: readonly { permissionSetId: string; branchId?: string }[] },
>(operators: readonly T[], setId: string): SetUser<T>[] {
  return operators.flatMap((operator) => {
    const branchIds = operator.assignments
      .filter((row) => row.permissionSetId === setId)
      .map((row) => row.branchId);
    return branchIds.length === 0 ? [] : [{ operator, branchIds }];
  });
}
