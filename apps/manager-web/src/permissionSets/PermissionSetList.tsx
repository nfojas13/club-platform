import { permissionSetUsers } from '@club/ui-shared';
import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../components/states';
import { useT } from '../i18n';
import { usePermissionSets } from '../operators/data';
import { Page } from '../pages/pages';
import { useAllOperators, useMayManage } from './data';

export function PermissionSetList() {
  const { t } = useT();
  const mayManage = useMayManage();
  const sets = usePermissionSets();
  const operators = useAllOperators();
  const location = useLocation();
  const navigate = useNavigate();
  const [deleted] = useState(() =>
    Boolean((location.state as { deleted?: boolean } | null)?.deleted),
  );
  // The message has been read: a reload or going back must not show it again.
  useEffect(() => {
    if (location.state) void navigate(location.pathname, { replace: true, state: null });
  }, [location, navigate]);
  const retry = () => void sets.refetch();

  return (
    <Page title={t('permissionSets:title')}>
      <div className="mt-4 flex max-w-3xl flex-col gap-4">
        <p role="status" className="text-sm font-medium">
          {deleted && t('permissionSets:deleted')}
        </p>
        {mayManage && (
          <Link
            to="/permission-sets/new"
            className="inline-flex min-h-11 items-center self-start rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground"
          >
            {t('permissionSets:add')}
          </Link>
        )}
        {!sets.data ? (
          sets.isError ? (
            <ErrorState error={sets.error} onRetry={retry} />
          ) : (
            <LoadingState />
          )
        ) : sets.data.length === 0 ? (
          <EmptyState />
        ) : (
          <>
            {sets.isError && <ErrorState error={sets.error} onRetry={retry} />}
            {operators.isError && (
              <>
                <p className="text-sm font-medium">{t('permissionSets:usageUnknown')}</p>
                <ErrorState error={operators.error} onRetry={() => void operators.refetch()} />
              </>
            )}
            <ul className="flex flex-col gap-2">
              {sets.data.map((set) => {
                const count = operators.data && permissionSetUsers(operators.data, set.id).length;
                return (
                  <li key={set.id}>
                    <Link
                      to={`/permission-sets/${set.id}`}
                      className="flex min-h-11 flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 hover:bg-muted"
                    >
                      <span className="min-w-0 break-words">
                        <span className="block font-semibold">{set.name}</span>
                        <span className="block text-sm text-muted-foreground">
                          {t('permissionSets:permissionCount', { count: set.permissions.length })}
                        </span>
                      </span>
                      <span className="text-sm font-medium">
                        {set.systemKey !== undefined && (
                          <span className="mr-3">{t('permissionSets:builtIn')}</span>
                        )}
                        {count === 0 && t('permissionSets:unused')}
                        {count ? t('permissionSets:usedByCount', { count }) : null}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </Page>
  );
}
