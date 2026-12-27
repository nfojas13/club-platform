/**
 * Permission evaluation, pure: the caller loads the operator's assignments and passes them in.
 * A key that is not in the catalogue is never granted (the evaluator fails closed), and the Owner
 * set is computed as "every key of the catalogue except the owner-only ones", so keys added later
 * reach owners without a migration (ADR 0018, ADR 0021).
 */

/** One assignment row with the keys of its permission set (an Owner set has `systemKey` 'owner' and no keys). */
export interface AssignmentRow {
  /** Null means all branches. */
  readonly branchId: string | null;
  readonly systemKey: string | null;
  readonly keys: readonly string[];
}

/** What an operator holds: keys for all branches, and keys per branch. */
export interface PermissionGrants {
  /** Holds the Owner system set (always for all branches). */
  readonly isOwner: boolean;
  readonly orgWide: ReadonlySet<string>;
  readonly byBranch: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Where a key is held, for filtering lists. */
export type BranchScope =
  { readonly all: true } | { readonly all: false; readonly branchIds: readonly string[] };

export const OWNER_SYSTEM_KEY = 'owner';

/**
 * Keys that the Owner set does not include, that only an Owner gives or takes away (for all
 * branches, without needing to hold them), and whose holders only an Owner manages (ADR 0021).
 * The same list as the contract's `OWNER_ONLY_PERMISSION_KEYS`; a server test keeps them equal.
 */
export const OWNER_ONLY_KEYS: readonly string[] = ['operators.idle_signout_exempt'];

export function isOwnerOnly(key: string): boolean {
  return OWNER_ONLY_KEYS.includes(key);
}

/** True when an owner-only key is held in any assignment. */
export function holdsOwnerOnlyKey(grants: PermissionGrants): boolean {
  return OWNER_ONLY_KEYS.some((key) => holdsPermissionAnywhere(grants, key));
}

export function buildGrants(
  catalogue: ReadonlySet<string>,
  rows: readonly AssignmentRow[],
): PermissionGrants {
  const orgWide = new Set<string>();
  const byBranch = new Map<string, Set<string>>();
  let isOwner = false;
  for (const row of rows) {
    // The database refuses an Owner assignment with a branch; if one ever appeared it grants nothing.
    const isOwnerRow = row.systemKey === OWNER_SYSTEM_KEY;
    if (isOwnerRow && row.branchId !== null) continue;
    if (isOwnerRow) isOwner = true;
    const keys = isOwnerRow
      ? [...catalogue].filter((key) => !isOwnerOnly(key))
      : row.keys.filter((key) => catalogue.has(key));
    let target = orgWide;
    if (row.branchId !== null) {
      target = byBranch.get(row.branchId) ?? new Set<string>();
      byBranch.set(row.branchId, target);
    }
    for (const key of keys) target.add(key);
  }
  return { isOwner, orgWide, byBranch };
}

/**
 * `branchId` null asks for the key in an all-branches assignment (organization scope). A branch id
 * is satisfied by an all-branches assignment or by an assignment of that branch.
 */
export function hasPermission(
  grants: PermissionGrants,
  key: string,
  branchId: string | null,
): boolean {
  if (grants.orgWide.has(key)) return true;
  return branchId !== null && (grants.byBranch.get(branchId)?.has(key) ?? false);
}

/** True when the key is held in any assignment at all (organization-wide or for some branch). */
export function holdsPermissionAnywhere(grants: PermissionGrants, key: string): boolean {
  if (grants.orgWide.has(key)) return true;
  for (const keys of grants.byBranch.values()) if (keys.has(key)) return true;
  return false;
}

/** The branches in which the key is held. `all` includes branches created later. */
export function branchesWithPermission(grants: PermissionGrants, key: string): BranchScope {
  if (grants.orgWide.has(key)) return { all: true };
  const branchIds: string[] = [];
  for (const [branchId, keys] of grants.byBranch) if (keys.has(key)) branchIds.push(branchId);
  return { all: false, branchIds };
}

/** Where a set is given: one branch, or null for all branches. */
export type GrantScope = string | null;

/** What the caller holds for `scope`: all-branches keys, plus that branch's keys when it is a branch. */
function heldAt(grants: PermissionGrants, key: string, scope: GrantScope): boolean {
  return scope === null ? grants.orgWide.has(key) : hasPermission(grants, key, scope);
}

/**
 * Target-subset rule: the caller covers the target when every key the target holds is held by the
 * caller in the same place. A target all-branches key needs a caller all-branches key; a target
 * branch key needs a caller key for that branch or for all branches. An empty target is covered.
 * A target with an owner-only key is covered by an Owner only, who need not hold that key.
 */
export function covers(caller: PermissionGrants, target: PermissionGrants): boolean {
  // Holding every key is not being an Owner: only an Owner covers an Owner.
  if (target.isOwner && !caller.isOwner) return false;
  if (holdsOwnerOnlyKey(target) && !caller.isOwner) return false;
  for (const key of target.orgWide) {
    if (!isOwnerOnly(key) && !caller.orgWide.has(key)) return false;
  }
  for (const [branchId, keys] of target.byBranch) {
    for (const key of keys) {
      if (!isOwnerOnly(key) && !hasPermission(caller, key, branchId)) return false;
    }
  }
  return true;
}

/**
 * Grant escalation: may the caller give a set with these keys at `scope`? Every key must be held
 * at that scope. The Owner set is only given by an owner, and only for all branches. A key outside
 * the catalogue is never held, so it is refused. An owner-only key is given by an Owner, for all
 * branches, whether or not they hold it; holding it is not enough for anyone else.
 */
export function canGrantSet(
  caller: PermissionGrants,
  set: { readonly systemKey: string | null; readonly keys: readonly string[] },
  scope: GrantScope,
): boolean {
  if (set.systemKey === OWNER_SYSTEM_KEY) return caller.isOwner && scope === null;
  return set.keys.every((key) =>
    isOwnerOnly(key) ? caller.isOwner && scope === null : heldAt(caller, key, scope),
  );
}

/**
 * Operator management (create, change, disable, reset, replace assignments). Only an Owner may act
 * on an Owner; nobody changes their own assignments; and the caller must cover the target (target
 * grants include assignments of archived branches, which the caller's own grants do not, so such a
 * grant that exceeds the caller's is not covered).
 *
 * "Self" is decided here, from the two ids, and never from a flag the caller computed. Both ids must
 * be the canonical ids read from the database rows (the same row can be written in upper case,
 * with braces or without hyphens). The comparison also ignores case, as a last guard.
 */
export function canManageOperator(
  caller: PermissionGrants,
  target: PermissionGrants,
  ids: { readonly callerId: string; readonly targetId: string },
): boolean {
  if (ids.callerId.toLowerCase() === ids.targetId.toLowerCase()) return false;
  if (target.isOwner && !caller.isOwner) return false;
  return covers(caller, target);
}

/** How a permission set is used, read inside the writing transaction (archived branches included). */
export type PermissionSetUsage =
  | { readonly unused: true }
  | {
      readonly unused: false;
      /** Where the set is assigned; null for all branches. Must not be empty. */
      readonly assignedScopes: readonly GrantScope[];
      /** The current grants of the operators that hold the set. */
      readonly assignees: readonly PermissionGrants[];
    };

/**
 * Editing a permission set changes every assignment of it. Added keys need the caller to be able
 * to grant them at each place the set is assigned. Removed keys weaken the assignees, so the caller
 * must cover each of them (nobody lowers the rights of someone who outranks them). A set that is
 * in use but reports no scope or no assignee is refused: that would be a failed read, not "unused".
 * Pass `{ unused: true }` only when the transaction found no assignment at all.
 */
export function canEditPermissionSet(
  caller: PermissionGrants,
  edit: { readonly addedKeys: readonly string[]; readonly removedKeys: readonly string[] },
  usage: PermissionSetUsage,
): boolean {
  if (usage.unused) return true;
  if (usage.assignedScopes.length === 0 || usage.assignees.length === 0) return false;
  // An owner-only key counts as held by an Owner everywhere, as every other key does for them;
  // that it cannot enter a set of one branch is the rule for organization-level keys.
  if (
    !usage.assignedScopes.every((scope) =>
      edit.addedKeys.every((key) =>
        isOwnerOnly(key) ? caller.isOwner : heldAt(caller, key, scope),
      ),
    )
  ) {
    return false;
  }
  return edit.removedKeys.length === 0 || usage.assignees.every((a) => covers(caller, a));
}
