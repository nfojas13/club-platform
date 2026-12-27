// Editing rules of permission sets, shared by web and mobile. They only keep the screen from
// offering what the server always refuses: the server checks everything again.
import type { PermissionGrant, PermissionKey } from '@club/contracts';
import { z } from 'zod';
import { allBranchesOnly, nameSchema } from './operator-schemas.js';
import { can } from './permissions.js';

export const permissionSetNameSchema = z.object({ name: nameSchema });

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

export type PermissionLock = 'not_held' | 'owner_only' | 'single_branch_use';

/** What the catalogue (GET /permissions) says about a key that only an Owner gives (ADR 0021). */
export interface OwnerOnlyInfo {
  readonly ownerOnly?: boolean;
  readonly callerMayGrant?: boolean;
}

/**
 * Whether this operator may have this permission in a set they save. An owner-only key goes by the
 * server's `callerMayGrant`, as an Owner gives it without holding it.
 */
export function mayPutInSet(
  grants: readonly PermissionGrant[],
  key: string,
  info?: OwnerOnlyInfo,
): key is PermissionKey {
  return info?.ownerOnly ? info.callerMayGrant === true : holdsForAllBranches(grants, key);
}

/** Why the server would refuse to add this permission to a set. */
export function permissionLock(
  grants: readonly PermissionGrant[],
  key: string,
  /** Someone has the set for one branch only. */
  singleBranchUse: boolean,
  info?: OwnerOnlyInfo,
): PermissionLock | undefined {
  if (!mayPutInSet(grants, key, info)) return info?.ownerOnly ? 'owner_only' : 'not_held';
  if (singleBranchUse && allBranchesOnly({ permissions: [key] })) return 'single_branch_use';
  return undefined;
}
