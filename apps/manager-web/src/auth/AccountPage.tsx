import { useT } from '../i18n';
import { useOperator } from '../operator/context';
import { NotFoundPage, Page } from '../pages/pages';
import { ChangePasswordForm } from './ChangePasswordForm';
import { useAuth } from './context';
import { SessionList } from './SessionList';

/** The operator's own password and sessions. Every operator may open it. */
export function AccountPage() {
  const { t } = useT();
  const auth = useAuth();
  const state = useOperator();
  if (!auth || state.status !== 'signed-in') return <NotFoundPage />;
  return (
    <Page title={t('auth:account')}>
      <div className="mt-4 flex max-w-2xl flex-col gap-8">
        <p className="text-muted-foreground">
          {state.operator.displayName} ({state.operator.username})
        </p>
        <SessionList auth={auth} operator={state.operator} />
        <section className="flex max-w-sm flex-col gap-3">
          <h2 className="text-lg font-semibold">{t('auth:changePassword')}</h2>
          <ChangePasswordForm auth={auth} />
        </section>
      </div>
    </Page>
  );
}
