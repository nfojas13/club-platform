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
 *   5a. the PC lock of a branch, exclusive (`lockBranchPcs`): revoking a setup key or archiving the
 *       branch, before the key row is written or the branch row is taken FOR UPDATE
 *   6. writes: assignments, sessions
 * Block, allow again, remove and replace of a PC (P2-35) take 0 to 2, then 5a, then the device
 * rows FOR UPDATE, then the station rows FOR NO KEY UPDATE by id, then the session rows. A member
 * disable or reset locks session rows and then only key shares the station (the event it inserts),
 * which that lock lets through. A token request of a PC is like a hello (PC lock shared, key read
 * again); it takes no row lock, except that flagging a duplicate updates the device row.
 * A PC authenticating its socket (P2-38) takes none of 0 to 5a: only its device row FOR NO KEY
 * UPDATE, then the session rows of its seat that another boot id started. Every session start has
 * to lock that device row (FOR NO KEY UPDATE or stronger), so the two never run at once.
 * A session start (P2-11) takes none of 0 to 4 and 5a. It takes its branch row FOR SHARE (step 5,
 * so an archive waits for it or it reads the archive), then the device row FOR NO KEY UPDATE, the
 * station row FOR SHARE, the customer row and the session rows.
 * Staff seat actions (P2-13) take 0 and 2 (`loadActor`), never 1.
 * A sign-in, sign-out, message, restart and shutdown then take the order of a session start: branch
 * row FOR SHARE, device row, station row FOR SHARE, customer and session rows. Lock, unlock and
 * maintenance take NO device lock: the branch row FOR SHARE, then the station row FOR NO KEY UPDATE,
 * which a session start waits for (FOR SHARE) and the key share of a session event passes. They must
 * not take a device row after it, and they lock no session row.
 * A permission-set edit (P1-18) takes, instead of 3 to 5: the operator rows of everyone who holds
 * the set, ordered by id (`loadTargetGrantsIn`), and only then the set row FOR UPDATE. Before that
 * upgrade it can already hold the set FOR SHARE (through the caller or an earlier holder) while it
 * waits for a later holder. That is safe ONLY because every FOR UPDATE on a set row is taken under
 * this lock: a writer that locked a set FOR UPDATE without it could deadlock with an edit. A delete
 * takes the set row FOR UPDATE only (a set in use is refused).
 * A PC saying hello (P2-06) takes none of 0 to 5. It takes the PC lock of its key's branch SHARED
 * (`shareBranchPcs`), reads the key again, and only then locks its device row and, to add itself,
 * the adding lock of the branch. It holds no row of the branch before the PC lock, and never waits
 * for this lock or an operator row. A shared request queues behind a waiting exclusive one, so a
 * stream of hellos cannot keep a revoke or an archive waiting (row locks FOR SHARE could).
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

const branchPcsKey = (branchId: string) => sql`hashtextextended(${'pc-branch:' + branchId}, 0)`;

/** Held by a PC while it uses a setup key of the branch: any number at once. */
export async function shareBranchPcs(tx: Transaction, branchId: string): Promise<void> {
  await tx.db.execute(sql`SELECT pg_advisory_xact_lock_shared(${branchPcsKey(branchId)})`);
}

/**
 * Taken to revoke a setup key or archive the branch: waits for the PCs in flight, and the ones that
 * come after wait for this transaction and then read what it committed.
 */
export async function lockBranchPcs(tx: Transaction, branchId: string): Promise<void> {
  await tx.db.execute(sql`SELECT pg_advisory_xact_lock(${branchPcsKey(branchId)})`);
}
