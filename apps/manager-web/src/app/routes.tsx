import type { RouteObject } from 'react-router';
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
          ...NAV.map((entry) => ({
            path: entry.path,
            element: <ScreenPage key={entry.screen} entry={entry} />,
          })),
          { path: '*', element: <NotFoundPage /> },
        ],
      },
    ],
  },
];
