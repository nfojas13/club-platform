// Server data of the permission set screens. Commands and error texts are those of the operators.
import { can, areaMessageKey, permissionMessageKey, type components } from '@club/ui-shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useT } from '../i18n';
import {
  allPages,
  OPERATORS_KEY,
  outcomeUnknown,
  SETS_KEY,
  useSession,
  type Operator,
} from '../operators/data';

export type PermissionDefinition = components['schemas']['PermissionDefinition'];

export function useMayManage() {
  const { me } = useSession();
  return can(me.permissions, 'permission_sets.manage', 'organization');
}

/**
 * Runs inside a command, so that it also happens when the screen has been left: the cache follows
 * what the server did, and the profile is asked for again, as the change may concern this operator.
 * Nothing is done once another operator is signed in.
 */
export function useTracked(key: readonly string[] = SETS_KEY) {
  const { auth } = useSession();
  const queryClient = useQueryClient();
  return async function tracked<T>(
    send: () => Promise<T>,
    apply: (value: T) => Promise<unknown> | void,
  ): Promise<T> {
    const { generation } = auth.getSnapshot();
    const same = () => auth.getSnapshot().generation === generation;
    try {
      const value = await send();
      if (same()) {
        await apply(value);
        void auth.check();
      }
      return value;
    } catch (error) {
      // It may have been done.
      if (same() && outcomeUnknown(error)) {
        void queryClient.invalidateQueries({ queryKey: key });
        void auth.check();
      }
      throw error;
    }
  };
}

export function useCatalogue() {
  const { auth } = useSession();
  return useQuery({
    queryKey: ['permissions'],
    queryFn: () =>
      allPages<PermissionDefinition>((query) =>
        auth.client.request('get', '/permissions', { query }),
      ),
  });
}

/**
 * Every operator: the API has no list of who uses a set. It is under the key of the operator list,
 * so a change made on the operator screens drops it too.
 */
export function useAllOperators() {
  const { auth } = useSession();
  return useQuery({
    queryKey: [...OPERATORS_KEY, 'list', 'everyone'],
    queryFn: () =>
      allPages<Operator>((query) => auth.client.request('get', '/operators', { query })),
  });
}

export function usePermissionText() {
  const { t } = useT();
  return {
    area: (area: string) => {
      const key = areaMessageKey(area);
      return key ? t(key) : area;
    },
    permission: (permission: string) => {
      const key = permissionMessageKey(permission);
      return key ? t(key) : `${t('permissionSets:unknownPermission')}: ${permission}`;
    },
  };
}
