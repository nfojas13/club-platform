import type { PermissionGrant, PermissionKey } from '@club/contracts';

/**
 * Where the permission is needed. It mirrors `x-permission-scope` in the contract.
 *
 * - `organization`: held for all branches (operators, permission sets, organization settings,
 *   creating or archiving a branch).
 * - `{ branchId }`: held for that branch, or for all branches.
 * - `any-branch`: held for at least one branch. For navigation and branch-filtered lists, not for
 *   an action on one branch's record.
 */
export type PermissionScope = 'organization' | 'any-branch' | { readonly branchId: string };

/**
 * Whether to SHOW something to the signed-in operator, from `CurrentOperator.permissions`.
 * This only hides UI. It is not security: the API checks every request, and the UI must still
 * handle a 403. It answers false while the profile has not loaded.
 */
export function can(
  grants: readonly PermissionGrant[] | undefined,
  permission: PermissionKey,
  scope: PermissionScope,
): boolean {
  return (grants ?? []).some((grant) => {
    if (grant.permission !== permission) return false;
    if (grant.allBranches) return true;
    if (scope === 'organization') return false;
    const branchIds = grant.branchIds ?? [];
    return scope === 'any-branch' ? branchIds.length > 0 : branchIds.includes(scope.branchId);
  });
}
