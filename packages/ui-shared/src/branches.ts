import type { components } from '@club/contracts';

type Branch = components['schemas']['Branch'];

/** The branches an operator can work in: archived ones are left out. */
export function selectableBranches(branches: readonly Branch[]): Branch[] {
  return branches.filter((branch) => branch.status === 'active');
}

/** The remembered branch if it can still be chosen, otherwise the first one, if there is one. */
export function selectBranch(
  branches: readonly Branch[],
  preferredId: string | undefined,
): Branch | undefined {
  const active = selectableBranches(branches);
  return active.find((branch) => branch.id === preferredId) ?? active[0];
}
