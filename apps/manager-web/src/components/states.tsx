import { ApiError, NetworkError } from '@club/api-client';
import { problemMessageKey } from '@club/ui-shared';
import { CircleAlert, Inbox, LoaderCircle, Lock, WifiOff, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from './ui/button';
import { useT } from '../i18n';

function State({
  icon: Icon,
  title,
  role = 'status',
  spin = false,
  children,
}: {
  icon: LucideIcon;
  title: string;
  role?: 'status' | 'alert';
  spin?: boolean;
  children?: ReactNode;
}) {
  return (
    <div role={role} className="flex flex-col items-center gap-3 px-4 py-12 text-center">
      <Icon aria-hidden="true" className={spin ? 'size-8 motion-safe:animate-spin' : 'size-8'} />
      <p className="text-lg font-semibold">{title}</p>
      {children}
    </div>
  );
}

const Detail = ({ children }: { children: ReactNode }) => (
  <p className="max-w-prose text-muted-foreground">{children}</p>
);

export function LoadingState() {
  const { t } = useT();
  return <State icon={LoaderCircle} title={t('loading')} spin />;
}

export function EmptyState({ title, children }: { title?: string; children?: ReactNode }) {
  const { t } = useT();
  return (
    <State icon={Inbox} title={title ?? t('empty')}>
      {children && <Detail>{children}</Detail>}
    </State>
  );
}

export function NoPermissionState() {
  const { t } = useT();
  return (
    <State icon={Lock} title={t('shell:noPermissionTitle')}>
      <Detail>{t('noPermission')}</Detail>
    </State>
  );
}

export function OfflineState({ onRetry }: { onRetry?: () => void }) {
  const { t } = useT();
  return (
    <State role="alert" icon={WifiOff} title={t('shell:offlineTitle')}>
      <Detail>{t('errors:network')}</Detail>
      {onRetry && <Button onClick={onRetry}>{t('retry')}</Button>}
    </State>
  );
}

/** For a failed request. It chooses the offline or no-permission state when that is the cause. */
export function ErrorState({ error, onRetry }: { error?: unknown; onRetry?: () => void }) {
  const { t } = useT();
  if (error instanceof NetworkError) return <OfflineState onRetry={onRetry} />;
  if (error instanceof ApiError && error.code === 'forbidden') return <NoPermissionState />;
  const code = error instanceof ApiError ? error.code : undefined;
  return (
    <State role="alert" icon={CircleAlert} title={t('shell:errorTitle')}>
      <Detail>{t(code ? problemMessageKey(code) : 'errors:unknown')}</Detail>
      {onRetry && <Button onClick={onRetry}>{t('retry')}</Button>}
    </State>
  );
}
