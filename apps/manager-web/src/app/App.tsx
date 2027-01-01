import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { I18nextProvider } from 'react-i18next';
import type { DataRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { AuthProvider, useAuthSnapshot } from '../auth/context';
import { Notices } from '../auth/Notices';
import type { AuthStore } from '../auth/store';
import { createI18n } from '../i18n';
import { IdleSignOutGuard } from '../idle/IdleSignOutGuard';
import { OperatorProvider, type OperatorState } from '../operator/context';
import { PreferencesProvider } from '../preferences/context';
import { preferredLanguage } from '../preferences/language';
import { readPreference } from '../preferences/storage';
import { UpdateNotice } from '../update/UpdateNotice';

/** How often the profile is asked for while the app is on screen. */
export const PROFILE_CHECK_MS = 60_000;

type Props = { router: DataRouter } & (
  | { auth: AuthStore; operator?: never }
  /** A fixed operator and no server: tests of the shell and the sample profile. */
  | { operator: OperatorState; auth?: never }
);

export function App({ router, operator, auth }: Props) {
  return auth ? (
    <SignedInApp router={router} auth={auth} />
  ) : (
    <Frame router={router} operator={operator} />
  );
}

function SignedInApp({ router, auth }: { router: DataRouter; auth: AuthStore }) {
  const snapshot = useAuthSnapshot(auth);

  // A revoked session and changed permissions show without the operator doing anything.
  useEffect(() => {
    const check = () => {
      if (document.visibilityState === 'visible') void auth.check();
    };
    const timer = setInterval(check, PROFILE_CHECK_MS);
    // A returning network or tab: the live connection does not wait out its backoff.
    const reconnect = () => {
      if (auth.live?.status() === 'offline') auth.live.reconnectNow();
    };
    window.addEventListener('focus', reconnect);
    window.addEventListener('online', reconnect);
    window.addEventListener('focus', check);
    window.addEventListener('online', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', reconnect);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('focus', check);
      window.removeEventListener('online', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [auth]);

  return (
    <Frame
      router={router}
      auth={auth}
      operator={snapshot.operator}
      generation={snapshot.generation}
      queryClient={snapshot.queryClient}
    />
  );
}

function Frame({
  router,
  operator,
  auth,
  generation = 0,
  queryClient,
}: {
  router: DataRouter;
  operator: OperatorState;
  auth?: AuthStore;
  generation?: number;
  queryClient?: QueryClient;
}) {
  const [i18n] = useState(() =>
    createI18n(preferredLanguage(readPreference('club.language'), operator)),
  );
  const [ownQueryClient] = useState(() => new QueryClient());
  const sessionId = operator.status === 'signed-in' ? operator.operator.sessionId : undefined;
  return (
    <I18nextProvider i18n={i18n}>
      <OperatorProvider value={operator}>
        <PreferencesProvider>
          <AuthProvider value={auth}>
            {auth && <Notices auth={auth} />}
            {auth && sessionId !== undefined && (
              <IdleSignOutGuard
                key={`${generation}:${sessionId}`}
                auth={auth}
                sessionId={sessionId}
                checkEveryMs={PROFILE_CHECK_MS}
              />
            )}
            {/* A new operator gets an empty cache and freshly built screens. */}
            <QueryClientProvider key={generation} client={queryClient ?? ownQueryClient}>
              <RouterProvider router={router} />
            </QueryClientProvider>
            {/* Also on the sign-in screen: a tab left open is usually signed out. */}
            <UpdateNotice />
          </AuthProvider>
        </PreferencesProvider>
      </OperatorProvider>
    </I18nextProvider>
  );
}
