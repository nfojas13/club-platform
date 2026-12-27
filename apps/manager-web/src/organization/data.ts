// Server data of the organization and branch screens. Commands and error texts are those of the
// operators.
import { can, type components } from '@club/ui-shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { BRANCHES_KEY, listBranches, useSession } from '../shared/data';
import type { Notice, Report } from '../shared/parts';

export type Organization = components['schemas']['Organization'];

export const ORGANIZATION_KEY = ['organization'];

export function useOrganization() {
  const { auth } = useSession();
  return useQuery({
    queryKey: ORGANIZATION_KEY,
    queryFn: () => auth.client.request('get', '/organization'),
  });
}

/** The zones the server accepts as a change. */
export function useTimeZones() {
  const { auth } = useSession();
  return useQuery({
    queryKey: ['timeZones'],
    queryFn: () => auth.client.request('get', '/time-zones'),
  });
}

export function useBranchList() {
  const { auth } = useSession();
  return useQuery({ queryKey: BRANCHES_KEY, queryFn: () => listBranches(auth) });
}

/** Creating and archiving need the permission for all branches; renaming for that branch. */
export function useMayManageBranches(branchId?: string) {
  const { me } = useSession();
  return can(
    me.permissions,
    'branches.manage',
    branchId === undefined ? 'organization' : { branchId },
  );
}

/** A screen's notice, which takes the focus when it changes. */
export function useNotice(initial: () => Notice | undefined) {
  const [notice, setNotice] = useState(initial);
  const area = useRef<HTMLDivElement>(null);
  const [reports, setReports] = useState(0);
  useEffect(() => {
    if (reports === 0) return;
    // After a closing dialog has given focus back to its button.
    const timer = setTimeout(() => area.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [reports]);
  const report: Report = (next) => {
    setNotice(next);
    if (next) setReports((count) => count + 1);
  };
  return { notice, area, report };
}
