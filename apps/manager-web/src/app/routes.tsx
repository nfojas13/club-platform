import type { RouteObject } from 'react-router';
import { AccountPage } from '../auth/AccountPage';
import { NewOperator } from '../operators/NewOperator';
import { OperatorDetail } from '../operators/OperatorDetail';
import { OperatorList } from '../operators/OperatorList';
import { OperatorsRoute } from '../operators/OperatorsRoute';
import { NotFoundPage, RootError, RouteError, ScreenPage } from '../pages/pages';
import { AppShell } from './AppShell';
import { NAV } from './nav';

export const routes: RouteObject[] = [
  {
    element: <AppShell />,
    errorElement: <RootError />,
    children: [
      {
        errorElement: <RouteError />,
        children: [
          ...NAV.filter((entry) => entry.screen !== 'operators').map((entry) => ({
            path: entry.path,
            element: <ScreenPage key={entry.screen} entry={entry} />,
          })),
          ...[
            { path: '/operators', page: <OperatorList /> },
            { path: '/operators/new', page: <NewOperator /> },
            { path: '/operators/:operatorId', page: <OperatorDetail /> },
          ].map(({ path, page }) => ({ path, element: <OperatorsRoute>{page}</OperatorsRoute> })),
          { path: '/account', element: <AccountPage /> },
          { path: '*', element: <NotFoundPage /> },
        ],
      },
    ],
  },
];
