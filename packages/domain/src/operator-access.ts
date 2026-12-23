/**
 * Who may hold, grant and manage which permissions (ADR 0007, ADR 0017). Pure: the server loads
 * the assignments and asks these functions. A permission is held for all branches or for a list of
 * branches; "all branches" also covers a branch created later.
 */

/** One permission set given to an operator: `branchId` null means all branches. */
export interface PermissionGrant {
  readonly permissions: readonly string[];
  readonly branchId: string | null;
}

/** Where one permission is held. */
export interface Reach {
  readonly all: boolean;
  readonly branches: ReadonlySet<string>;
}

export type EffectiveGrants = ReadonlyMap<string, Reach>;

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

/** Merges assignments into where each permission is held. */
export function effectiveGrants(grants: readonly PermissionGrant[]): EffectiveGrants {
  const merged = new Map<string, { all: boolean; branches: Set<string> }>();
  for (const grant of grants) {
    for (const permission of grant.permissions) {
      let reach = merged.get(permission);
      if (reach === undefined) {
        reach = { all: false, branches: new Set() };
        merged.set(permission, reach);
      }
      if (grant.branchId === null) reach.all = true;
      else reach.branches.add(grant.branchId);
    }
  }
  return merged;
}

/** Holds the permission for all branches. */
export function holdsEverywhere(held: EffectiveGrants, permission: string): boolean {
  return held.get(permission)?.all === true;
}

/** Holds the permission for this branch (directly or through an all-branches assignment). */
export function holdsIn(held: EffectiveGrants, permission: string, branchId: string): boolean {
  const reach = held.get(permission);
  return reach !== undefined && (reach.all || reach.branches.has(branchId));
}

/**
 * The first permission of `wanted` that `holder` does not hold everywhere `wanted` holds it, or
 * undefined when `wanted` is a subset (the target rule of ADR 0017). An all-branches grant needs an
 * all-branches holding; a branch grant needs that branch or all branches.
 */
export function firstUncovered(
  holder: EffectiveGrants,
  wanted: EffectiveGrants,
): string | undefined {
  for (const [permission, reach] of wanted) {
    const mine = holder.get(permission);
    if (mine === undefined) return permission;
    if (mine.all) continue;
    if (reach.all) return permission;
    for (const branch of reach.branches) {
      if (!mine.branches.has(branch)) return permission;
    }
  }
  return undefined;
}

/** `wanted` is a subset of `holder`. */
export function covers(holder: EffectiveGrants, wanted: EffectiveGrants): boolean {
  return firstUncovered(holder, wanted) === undefined;
}

/** The caller may give this set for this branch only if they hold every key of it there. */
export function canGrant(
  holder: EffectiveGrants,
  permissions: readonly string[],
  branchId: string | null,
): boolean {
  return covers(holder, effectiveGrants([{ permissions, branchId }]));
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
