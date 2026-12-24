import { canOpenScreen } from '@club/ui-shared';
import type { ReactNode } from 'react';
import { NAV } from '../app/nav';
import { useAuth } from '../auth/context';
import { useOperator } from '../operator/context';
import { ScreenPage } from '../pages/pages';

/** Without a session or the permission, the plain screen explains it and nothing is asked for. */
export function OperatorsRoute({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const state = useOperator();
  const allowed =
    state.status === 'signed-in' && canOpenScreen(state.operator.permissions, 'operators');
  if (auth && allowed) return children;
  return <ScreenPage entry={NAV.find((entry) => entry.screen === 'operators')!} />;
}
