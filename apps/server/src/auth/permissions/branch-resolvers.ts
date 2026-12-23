import { Injectable } from '@nestjs/common';

/**
 * Finds the branch of one stored record. Each module that owns branch-scoped records implements
 * one and registers it under the resource type its routes name in `RequirePermission`.
 *
 * A resolver reads an immutable branch column (a record never moves between branches), so the branch
 * the guard authorised is the branch the handler works on. The handler must then use
 * `caller.branchId` in its own predicate.
 */
export interface BranchResolver {
  /**
   * The branch of the record, or undefined when there is no such record. Return a `BranchRef` when
   * the branch's status is known cheaply (a join), so handlers can refuse writes to an archived
   * branch: the guard itself does not decide on branch status.
   */
  branchOf(id: string): Promise<string | BranchRef | undefined>;
}

export interface BranchRef {
  readonly branchId: string;
  readonly archived?: boolean;
}

@Injectable()
export class BranchResolverRegistry {
  readonly #resolvers = new Map<string, BranchResolver>();

  register(type: string, resolver: BranchResolver): void {
    if (this.#resolvers.has(type)) throw new Error(`Two branch resolvers for "${type}"`);
    this.#resolvers.set(type, resolver);
  }

  has(type: string): boolean {
    return this.#resolvers.has(type);
  }

  async branchOf(type: string, id: string): Promise<BranchRef | undefined> {
    const resolver = this.#resolvers.get(type);
    if (resolver === undefined) throw new Error(`No branch resolver for "${type}"`);
    const found = await resolver.branchOf(id);
    return typeof found === 'string' ? { branchId: found } : found;
  }
}
