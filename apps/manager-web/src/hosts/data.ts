// Server data of the seat, group and PC settings screens. Everything here belongs to one branch.
import { can, type components } from '@club/ui-shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { allPages, useSession } from '../shared/data';

export type Station = components['schemas']['Station'];
export type HostGroup = components['schemas']['HostGroup'];
export type PcSettings = components['schemas']['PcSettings'];

export const stationsKey = (branchId: string) => ['hosts', branchId, 'stations'];
export const groupsKey = (branchId: string) => ['hosts', branchId, 'groups'];
export type Device = components['schemas']['Device'];
export type SetupCode = components['schemas']['SetupCode'];

/** How often an open list of PCs asks again: PCs add themselves. */
const DEVICES_REFRESH_MS = 15_000;

export const devicesKey = (branchId: string) => ['hosts', branchId, 'devices'];
export const setupCodesKey = (branchId: string) => ['hosts', branchId, 'setupCodes'];
export const settingsKey = (branchId: string) => ['hosts', branchId, 'settings'];

export function useStations(branchId: string) {
  const { auth } = useSession();
  return useQuery({
    queryKey: stationsKey(branchId),
    queryFn: () =>
      allPages<Station>((query) =>
        auth.client.request('get', '/branches/{branchId}/stations', {
          path: { branchId },
          query,
        }),
      ),
  });
}

export function useHostGroups(branchId: string) {
  const { auth } = useSession();
  return useQuery({
    queryKey: groupsKey(branchId),
    queryFn: () =>
      allPages<HostGroup>((query) =>
        auth.client.request('get', '/branches/{branchId}/host-groups', {
          path: { branchId },
          query,
        }),
      ),
  });
}

export function useDevices(branchId: string) {
  const { auth } = useSession();
  return useQuery({
    queryKey: devicesKey(branchId),
    refetchInterval: DEVICES_REFRESH_MS,
    queryFn: () =>
      allPages<Device>((query) =>
        auth.client.request('get', '/branches/{branchId}/devices', { path: { branchId }, query }),
      ),
  });
}

/** Lists the codes without their keys. Needs `devices.manage`. */
export function useSetupCodes(branchId: string) {
  const { auth } = useSession();
  return useQuery({
    queryKey: setupCodesKey(branchId),
    queryFn: () =>
      allPages<SetupCode>((query) =>
        auth.client.request('get', '/branches/{branchId}/setup-codes', {
          path: { branchId },
          query,
        }),
      ),
  });
}

export function usePcSettings(branchId: string) {
  const { auth } = useSession();
  return useQuery({
    queryKey: settingsKey(branchId),
    queryFn: () =>
      auth.client.request('get', '/branches/{branchId}/pc-settings', { path: { branchId } }),
  });
}

export function useBranchMay(branchId: string) {
  const { me } = useSession();
  return {
    /** Seats and groups. */
    manageHosts: can(me.permissions, 'hosts.manage', { branchId }),
    /** PC settings, the staff code, and anything that opens a PC. */
    manageDevices: can(me.permissions, 'devices.manage', { branchId }),
  };
}

/** Puts the server's answer in the cache, over any older answer still on its way. */
export function useAccept() {
  const queryClient = useQueryClient();
  return async <T>(key: readonly string[], change: (old: T) => T) => {
    await queryClient.cancelQueries({ queryKey: key });
    queryClient.setQueryData<T>(key, (old) => (old === undefined ? old : change(old)));
    void queryClient.invalidateQueries({ queryKey: key });
  };
}
