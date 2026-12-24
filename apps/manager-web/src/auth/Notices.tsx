import { Button } from '../components/ui/button';
import { useT } from '../i18n';
import { useAuthSnapshot } from './context';
import type { AuthStore, Notice } from './store';

const GOOD: readonly Notice[] = ['signedOut', 'otherDevicesSignedOut'];

/**
 * What happened to the session. Both live regions stay in the page across sign-in and sign-out, so
 * screen readers announce what appears in them.
 */
export function Notices({ auth }: { auth: AuthStore }) {
  const { t } = useT();
  const { notice } = useAuthSnapshot(auth);
  const good = notice !== undefined && GOOD.includes(notice);
  const content = notice && (
    <div className="flex flex-wrap items-center justify-between gap-2 bg-warning px-4 py-2 text-sm font-medium text-warning-foreground">
      <p className="max-w-prose">{t(`auth:${notice}`)}</p>
      <Button variant="ghost" onClick={() => auth.dismissNotice()}>
        {t('auth:dismiss')}
      </Button>
    </div>
  );
  return (
    <>
      <div role="status">{good && content}</div>
      <div role="alert">{!good && content}</div>
    </>
  );
}
