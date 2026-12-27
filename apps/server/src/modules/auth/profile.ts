import type { Branch, CurrentOperator, PermissionGrant } from '@club/contracts';
import { isOwnerOnly } from '@club/domain';
import type { ProfileData } from '../../db/auth-repository.js';

/**
 * Merges the assignments of an operator into the effective permissions shown to the apps (06,
 * CurrentOperator). For display only: every request is checked by the server. The Owner set holds
 * every key of the catalogue except the owner-only ones (ADR 0021), computed here. A permission held for all branches wins over a list;
 * branches that are archived grant nothing (ADR 0017) but are still listed.
 */
export function buildProfile(
  operator: { id: string; username: string; displayName: string; mustChangePassword: boolean },
  sessionId: string,
  data: ProfileData,
  catalogue: readonly string[],
): CurrentOperator {
  const itemsBySet = new Map<string, string[]>();
  for (const item of data.items) {
    itemsBySet.set(item.setId, [...(itemsBySet.get(item.setId) ?? []), item.key]);
  }
  const activeBranches = new Set(
    data.branches.filter((b) => b.status === 'active').map((b) => b.id),
  );
  const everywhere = new Set<string>();
  const perBranch = new Map<string, Set<string>>();
  const heldBranches = new Set<string>();
  let anyAllBranches = false;
  const ownerKeys = catalogue.filter((key) => !isOwnerOnly(key));

  for (const assignment of data.assignments) {
    const keys = assignment.isOwnerSet ? ownerKeys : (itemsBySet.get(assignment.setId) ?? []);
    if (assignment.branchId === null) {
      anyAllBranches = true;
      for (const key of keys) everywhere.add(key);
    } else {
      heldBranches.add(assignment.branchId);
      if (!activeBranches.has(assignment.branchId)) continue;
      for (const key of keys) {
        const set = perBranch.get(key) ?? new Set<string>();
        set.add(assignment.branchId);
        perBranch.set(key, set);
      }
    }
  }

  const permissions: PermissionGrant[] = [...everywhere]
    .sort(byCode)
    .map((permission) => ({ permission, allBranches: true }));
  for (const [permission, ids] of [...perBranch].sort(([a], [b]) => byCode(a, b))) {
    if (everywhere.has(permission)) continue;
    permissions.push({ permission, allBranches: false, branchIds: [...ids].sort(byCode) });
  }

  const branches: Branch[] = data.branches
    .filter((b) => anyAllBranches || heldBranches.has(b.id))
    .map((b) => ({
      id: b.id,
      code: b.code,
      name: b.name,
      status: b.status as Branch['status'],
      version: b.version,
    }));

  return {
    id: operator.id,
    username: operator.username,
    displayName: operator.displayName,
    mustChangePassword: operator.mustChangePassword,
    sessionId,
    organization: data.organization,
    branches,
    permissions,
  };
}

const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The permission needed to sign in from the mobile app, in at least one branch. */
export const MOBILE_PERMISSION = 'mobile.use';

export const holdsPermission = (profile: CurrentOperator, key: string): boolean =>
  profile.permissions.some((p) => p.permission === key);
