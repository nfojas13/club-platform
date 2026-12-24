import { canOpenScreen, type ScreenId } from '@club/ui-shared';
import type { ReactNode } from 'react';
import { useAuth } from '../auth/context';
import { useOperator } from '../operator/context';
import { ScreenPage } from '../pages/pages';
import { NAV } from './nav';

/** Without a session or the permission, the plain screen explains it and nothing is asked for. */
export function SessionRoute({ screen, children }: { screen: ScreenId; children: ReactNode }) {
  const auth = useAuth();
  const state = useOperator();
  const allowed = state.status === 'signed-in' && canOpenScreen(state.operator.permissions, screen);
  if (auth && allowed) return children;
  return <ScreenPage entry={NAV.find((entry) => entry.screen === screen)!} />;
}
