import type { RouteObject } from 'react-router';
import { AccountPage } from '../auth/AccountPage';
import { Devices } from '../hosts/Devices';
import { HostGroups } from '../hosts/HostGroups';
import { LiveMapPage } from '../hosts/LiveMap';
import { PcSettings } from '../hosts/PcSettings';
import { StationDetail } from '../hosts/StationDetail';
import { StationList } from '../hosts/StationList';
import { MemberDetail } from '../members/MemberDetail';
import { MemberList } from '../members/MemberList';
import { NewMember } from '../members/NewMember';
import { NewOperator } from '../operators/NewOperator';
import { OperatorDetail } from '../operators/OperatorDetail';
import { OperatorList } from '../operators/OperatorList';
import { BranchDetail } from '../organization/BranchDetail';
import { BranchList } from '../organization/BranchList';
import { NewBranch } from '../organization/NewBranch';
import { OrganizationPage } from '../organization/OrganizationPage';
import { NewPermissionSet } from '../permissionSets/NewPermissionSet';
import { PermissionSetDetail } from '../permissionSets/PermissionSetDetail';
import { PermissionSetList } from '../permissionSets/PermissionSetList';
import { NotFoundPage, RootError, RouteError, ScreenPage } from '../pages/pages';
import { AppShell } from './AppShell';
import { NAV } from './nav';
import { SessionRoute } from './SessionRoute';

export const routes: RouteObject[] = [
  {
    element: <AppShell />,
    errorElement: <RootError />,
    children: [
      {
        errorElement: <RouteError />,
        children: [
          ...NAV.filter((entry) => entry.screen === 'home').map((entry) => ({
            path: entry.path,
            element: <ScreenPage key={entry.screen} entry={entry} />,
          })),
          {
            path: '/organization',
            element: (
              <SessionRoute screen="organization">
                <OrganizationPage />
              </SessionRoute>
            ),
          },
          ...[
            { path: '/branches', page: <BranchList /> },
            { path: '/branches/new', page: <NewBranch /> },
            { path: '/branches/:branchId', page: <BranchDetail /> },
          ].map(({ path, page }) => ({
            path,
            element: <SessionRoute screen="branches">{page}</SessionRoute>,
          })),
          ...[
            { path: '/members', page: <MemberList /> },
            { path: '/members/new', page: <NewMember /> },
            { path: '/members/:memberId', page: <MemberDetail /> },
          ].map(({ path, page }) => ({
            path,
            element: <SessionRoute screen="members">{page}</SessionRoute>,
          })),
          ...[
            { path: '/pcs', page: <StationList /> },
            { path: '/pcs/map', page: <LiveMapPage /> },
            { path: '/pcs/devices', page: <Devices /> },
            { path: '/pcs/groups', page: <HostGroups /> },
            { path: '/pcs/settings', page: <PcSettings /> },
            { path: '/pcs/seats/:stationId', page: <StationDetail /> },
          ].map(({ path, page }) => ({
            path,
            element: <SessionRoute screen="hosts">{page}</SessionRoute>,
          })),
          ...[
            { path: '/operators', page: <OperatorList /> },
            { path: '/operators/new', page: <NewOperator /> },
            { path: '/operators/:operatorId', page: <OperatorDetail /> },
          ].map(({ path, page }) => ({
            path,
            element: <SessionRoute screen="operators">{page}</SessionRoute>,
          })),
          ...[
            { path: '/permission-sets', page: <PermissionSetList /> },
            { path: '/permission-sets/new', page: <NewPermissionSet /> },
            { path: '/permission-sets/:setId', page: <PermissionSetDetail /> },
          ].map(({ path, page }) => ({
            path,
            element: <SessionRoute screen="permissionSets">{page}</SessionRoute>,
          })),
          { path: '/account', element: <AccountPage /> },
          { path: '*', element: <NotFoundPage /> },
        ],
      },
    ],
  },
];
