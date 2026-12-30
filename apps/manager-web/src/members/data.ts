// Server data of the member screens. Commands and error texts are those of ../shared.
import { can, type components } from '@club/ui-shared';
import { useSession } from '../shared/data';

export type Member = components['schemas']['Customer'];

export const MEMBERS_KEY = ['members'];
export const memberKey = (id: string) => [...MEMBERS_KEY, 'detail', id];

/** Members belong to the whole club: held in any branch is enough (ADR 0027). */
export function useMayManageMembers() {
  const { me } = useSession();
  return can(me.permissions, 'customers.manage', 'any-branch');
}

/** Where a member may be added: the permission is needed in the home branch itself. */
export function useHomeBranches() {
  const { me } = useSession();
  return me.branches.filter(
    (branch) =>
      branch.status === 'active' &&
      can(me.permissions, 'customers.manage', { branchId: branch.id }),
  );
}
