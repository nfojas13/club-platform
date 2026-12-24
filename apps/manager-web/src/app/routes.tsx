import type { RouteObject } from 'react-router';
import { AccountPage } from '../auth/AccountPage';
import { NewOperator } from '../operators/NewOperator';
import { OperatorDetail } from '../operators/OperatorDetail';
import { OperatorList } from '../operators/OperatorList';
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
          ...NAV.filter((entry) => !['operators', 'permissionSets'].includes(entry.screen)).map(
            (entry) => ({
              path: entry.path,
              element: <ScreenPage key={entry.screen} entry={entry} />,
            }),
          ),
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
