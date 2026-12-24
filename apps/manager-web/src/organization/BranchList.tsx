import { Link } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../components/states';
import { useT } from '../i18n';
import { Page } from '../pages/pages';
import { useBranchList, useMayManageBranches } from './data';

export function BranchList() {
  const { t } = useT();
  const mayCreate = useMayManageBranches();
  const branches = useBranchList();
  const retry = () => void branches.refetch();

  return (
    <Page title={t('organization:branches')}>
      <div className="mt-4 flex max-w-3xl flex-col gap-4">
        {mayCreate && (
          <Link
            to="/branches/new"
            className="inline-flex min-h-11 items-center self-start rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground"
          >
            {t('organization:addBranch')}
          </Link>
        )}
        {branches.isError && <ErrorState error={branches.error} onRetry={retry} />}
        {!branches.data ? (
          !branches.isError && <LoadingState />
        ) : branches.data.length === 0 ? (
          <EmptyState />
        ) : (
          <ul className="flex flex-col gap-2">
            {branches.data.map((branch) => (
              <li key={branch.id}>
                <Link
                  to={`/branches/${branch.id}`}
                  className="flex min-h-11 flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 hover:bg-muted"
                >
                  <span className="min-w-0 break-words">
                    <span className="block font-semibold">{branch.name}</span>
                    <span className="block text-sm text-muted-foreground">{branch.code}</span>
                  </span>
                  <span className="text-sm font-medium">{t(`organization:${branch.status}`)}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Page>
  );
}
