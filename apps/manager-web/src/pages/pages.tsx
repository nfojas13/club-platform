import { canOpenScreen } from '@club/ui-shared';
import { useEffect, type ReactNode } from 'react';
import { useRouteError } from 'react-router';
import type { NavEntry } from '../app/nav';
import { EmptyState, ErrorState, NoPermissionState } from '../components/states';
import { useOperator } from '../operator/context';
import { useT } from '../i18n';

/** Heading and browser tab title of one screen. */
export function Page({ title, children }: { title: string; children: ReactNode }) {
  const { t } = useT();
  const appName = t('shell:appName');
  useEffect(() => {
    document.title = `${title} - ${appName}`;
  }, [title, appName]);
  return (
    <>
      {/* A name without spaces must not push the page sideways on a phone. */}
      <h1 className="text-2xl font-semibold wrap-anywhere">{title}</h1>
      {children}
    </>
  );
}

/** One screen of the navigation. P1-26 to P1-28 replace the placeholder content. */
export function ScreenPage({ entry }: { entry: NavEntry }) {
  const { t } = useT();
  const state = useOperator();
  const grants = state.status === 'signed-in' ? state.operator.permissions : undefined;
  return (
    <Page title={t(entry.label)}>
      {!canOpenScreen(grants, entry.screen) ? (
        <NoPermissionState />
      ) : (
        <EmptyState>
          {t(entry.screen === 'home' ? 'shell:homeBody' : 'shell:comingSoon')}
        </EmptyState>
      )}
    </Page>
  );
}

export function NotFoundPage() {
  const { t } = useT();
  return (
    <Page title={t('notFound')}>
      <EmptyState title={t('errors:problem.not_found')} />
    </Page>
  );
}

/** A screen that crashed. The frame and navigation stay. */
export function RouteError() {
  const error = useRouteError();
  return <ErrorState error={error} onRetry={() => window.location.reload()} />;
}

/** The frame itself crashed, so nothing of it is shown. Without this the router's English page is. */
export function RootError() {
  return (
    <main className="p-4">
      <RouteError />
    </main>
  );
}
