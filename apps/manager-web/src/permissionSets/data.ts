// Server data of the permission set screens. Commands and error texts are in ../shared.
import { can, areaMessageKey, permissionMessageKey, type components } from '@club/ui-shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useT } from '../i18n';
import {
  allPages,
  OPERATORS_KEY,
  outcomeUnknown,
  SETS_KEY,
  useSession,
  type PermissionSet,
} from '../shared/data';

export type PermissionDefinition = components['schemas']['PermissionDefinition'];
export type SetOperator = components['schemas']['PermissionSetOperator'];

/** Under the key of the list, so what drops the list drops this too. */
export const setKey = (id: string) => [...SETS_KEY, 'set', id];

export function usePermissionSet(id: string) {
  const { auth } = useSession();
  return useQuery({
    queryKey: setKey(id),
    queryFn: (): Promise<PermissionSet> =>
      auth.client.request('get', '/permission-sets/{permissionSetId}', {
        path: { permissionSetId: id },
      }),
  });
}

/** Under the key of the operator list, so a change on the operator screens drops it too. */
export function useSetOperators(id: string) {
  const { auth } = useSession();
  return useQuery({
    queryKey: [...OPERATORS_KEY, 'list', 'set-users', id],
    queryFn: () =>
      allPages<SetOperator>((query) =>
        auth.client.request('get', '/permission-sets/{permissionSetId}/operators', {
          path: { permissionSetId: id },
          query,
        }),
      ),
  });
}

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
