import { useEffect, useState } from 'react';
import { Button } from '../components/ui/button';
import { useT } from '../i18n';
import { applyUpdate, watchForUpdate } from './serviceWorker';

const reloadPage = () => window.location.reload();

/**
 * Offers a new version of the app. It blocks nothing and cannot be lost: the operator reloads when
 * their work is saved. The live region stays in the page, so screen readers announce the offer.
 */
export function UpdateNotice({ reload = reloadPage }: { reload?: () => void }) {
  const { t } = useT();
  const [registration, setRegistration] = useState<ServiceWorkerRegistration>();
  const [reloading, setReloading] = useState(false);

  useEffect(() => {
    // Absent without https, and in browsers that have it switched off.
    const container = navigator.serviceWorker;
    if (!container) return;
    return watchForUpdate(container, setRegistration);
  }, []);

  // After the screens and stuck to the bottom: appearing moves nothing under a finger.
  return (
    <div role="status" className="sticky bottom-0">
      {registration && (
        <div className="flex flex-wrap items-center justify-between gap-2 bg-warning px-4 py-2 text-sm font-medium text-warning-foreground">
          <p className="max-w-prose">{t('shell:updateReady')}</p>
          <Button
            variant="ghost"
            aria-disabled={reloading}
            onClick={() => {
              if (reloading) return;
              setReloading(true);
              applyUpdate(registration, reload);
            }}
          >
            {t(reloading ? 'shell:updateReloading' : 'reload')}
          </Button>
        </div>
      )}
    </div>
  );
}
