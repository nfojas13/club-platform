import { Injectable } from '@nestjs/common';
import type { Transaction } from '../../db/index.js';

/** True while the branch has something open that must be closed before it can be archived. */
export type BranchUsageCheck = (tx: Transaction, branchId: string) => Promise<boolean>;

/**
 * Where the modules that own sessions, shifts and the like (later phases) say that a branch is in
 * use (409 `branch_in_use`). Register once, at module start.
 *
 * A check runs inside the archive transaction (READ COMMITTED), after the branch row is locked FOR
 * UPDATE. So that nothing opens behind its back, whatever opens such a thing must, in its own
 * transaction, lock the branch row FOR SHARE, read `status = 'active'` under that lock, and only
 * then insert.
 */
@Injectable()
export class BranchUsageRegistry {
  readonly #checks: BranchUsageCheck[] = [];

  register(check: BranchUsageCheck): void {
    this.#checks.push(check);
  }

  async inUse(tx: Transaction, branchId: string): Promise<boolean> {
    for (const check of this.#checks) {
      if (await check(tx, branchId)) return true;
    }
    return false;
  }
}
