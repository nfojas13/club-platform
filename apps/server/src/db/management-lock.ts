import { sql } from 'drizzle-orm';
import type { Transaction } from './database.js';

/**
 * The management lock: ONE transaction-level advisory lock that every write deciding who may do what
 * to whom takes FIRST, in its own transaction: operators (create, rename, disable, enable, reset a
 * password, revoke sessions, replace assignments, unlock a login), permission sets (P1-18: create, edit, delete) and
 * the organization and its branches (P1-19: change the organization; create, rename and archive a
 * branch). Two such writes therefore never run at the same time, so a check made under the lock
 * (the last active owner, "the caller holds what they grant", "the set is not in use") cannot be
 * made stale by another writer before the change is committed. Reads never take it.
 *
 * Lock order, always from the top (a lock lower in the list is never held while waiting for one
 * above it, so there is no cycle):
 *   0. the idempotency lock of the request (per scope and key; taken by `IdempotencyService.run`)
 *   1. THIS lock (`lockManagement`)
 *   2. the caller's operator row FOR SHARE, their permission-set rows FOR SHARE, then the items
 *      (`PermissionService.loadForUpdateIn`)
 *   3. the target operator row FOR UPDATE, its set rows FOR SHARE (`loadTargetGrantsIn`)
 *   4. the sets about to be granted FOR SHARE (`loadSetsForGrantIn`), ordered by id
 *   5. branch rows FOR SHARE, ordered by id
 *   6. writes: assignments, sessions
 * A permission-set edit (P1-18) takes, instead of 3 to 5: the operator rows of everyone who holds
 * the set, ordered by id (`loadTargetGrantsIn`), and only then the set row FOR UPDATE. Before that
 * upgrade it can already hold the set FOR SHARE (through the caller or an earlier holder) while it
 * waits for a later holder. That is safe ONLY because every FOR UPDATE on a set row is taken under
 * this lock: a writer that locked a set FOR UPDATE without it could deadlock with an edit. A delete
 * takes the set row FOR UPDATE only (a set in use is refused).
 * The organization and branch writes (P1-19) take 0 (create and archive only), 1 and 2; changing the
 * organization and creating or renaming a branch lock nothing below that but the row they write. An
 * archive takes, instead of 3 to 5: the operator rows of everyone assigned to the branch FOR UPDATE
 * (their sets FOR SHARE), ordered by operator id, and only then the branch row FOR UPDATE, so it
 * waits for whoever holds that branch FOR SHARE; then it writes the branch, the operators and their
 * sessions. Whatever later opens something in a branch locks the branch row FOR SHARE (see
 * `BranchUsageRegistry`) and must not then wait for an operator row or for this lock.
 * Login, refresh, sign-out and change own password never take this lock. They take operator row and session row locks only, and none of
 * them waits for this lock while holding one, so they can wait for a management write (on the row
 * it holds) but never form a cycle with it. A deadlock between row locks is still possible in
 * theory (two writers upgrading the same share lock); PostgreSQL ends one of them with 40P01 and
 * `Database.withTransaction` runs it again.
 */
export const MANAGEMENT_LOCK_NAME = 'club.management';

export async function lockManagement(tx: Transaction): Promise<void> {
  await tx.db.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${MANAGEMENT_LOCK_NAME}, 0))`,
  );
}
