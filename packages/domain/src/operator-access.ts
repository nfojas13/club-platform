/**
 * Helpers of operator management that `permissions.ts` does not have (ADR 0017). Who holds, covers
 * and may grant what is in `permissions.ts` (`buildGrants`, `covers`, `canGrantSet`,
 * `canManageOperator`); this file only has the replace-assignments diff and the rule for keys that
 * cannot be held for one branch.
 */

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
