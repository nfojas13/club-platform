import type { PermissionGrant, PermissionKey } from '@club/contracts';
import { can, type PermissionScope } from './permissions.js';

export type ScreenId =
  'home' | 'members' | 'hosts' | 'operators' | 'permissionSets' | 'organization' | 'branches';

interface ScreenAccess {
  readonly permission: PermissionKey;
  readonly scope: PermissionScope;
}

/** What opening each screen needs, as the list endpoint behind it declares it. */
const SCREEN_ACCESS: Record<ScreenId, ScreenAccess | null> = {
  home: null,
  // Members belong to the whole club: one branch is enough (ADR 0027).
  members: { permission: 'customers.view', scope: 'any-branch' },
  // Seats belong to a branch: one is enough to open the screen.
  hosts: { permission: 'hosts.view', scope: 'any-branch' },
  operators: { permission: 'operators.view', scope: 'organization' },
  permissionSets: { permission: 'operators.view', scope: 'organization' },
  organization: { permission: 'organization.view', scope: 'organization' },
  branches: { permission: 'branches.view', scope: 'any-branch' },
};

/** Whether to show the way into a screen. Like `can`, this is not security. */
export function canOpenScreen(
  grants: readonly PermissionGrant[] | undefined,
  screen: ScreenId,
): boolean {
  const access = SCREEN_ACCESS[screen];
  return access === null || can(grants, access.permission, access.scope);
}
