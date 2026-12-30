import { useInfiniteQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { TextField } from '../components/ui/form';
import { SelectField } from '../components/ui/select-field';
import { useT } from '../i18n';
import { Page } from '../pages/pages';
import { useSession } from '../shared/data';
import { MEMBERS_KEY, useHomeBranches, type Member } from './data';

export function MemberList() {
  const { t } = useT();
  const { auth } = useSession();
  // Only with a branch to add to: the permission in an archived one is not enough.
  const mayAdd = useHomeBranches().length > 0;
  const [status, setStatus] = useState<'' | Member['status']>('');
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');

  const list = useInfiniteQuery({
    queryKey: [...MEMBERS_KEY, 'list', status, q],
    queryFn: ({ pageParam }) =>
      auth.client.request('get', '/customers', {
        query: {
          ...(status === '' ? {} : { status }),
          ...(q === '' ? {} : { q }),
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.page.nextCursor,
  });
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];
  const retry = () => void list.refetch();

  function search(event: FormEvent) {
    event.preventDefault();
    const next = typed.trim();
    if (next === q) retry();
    else setQ(next);
  }

  return (
    <Page title={t('members:title')}>
      <div className="mt-4 flex max-w-3xl flex-col gap-4">
        {mayAdd && (
          <Link
            to="/members/new"
            className="inline-flex min-h-11 items-center self-start rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground"
          >
            {t('members:add')}
          </Link>
        )}
        <form
          role="search"
          onSubmit={search}
          className="flex flex-col gap-3 sm:flex-row sm:items-end"
        >
          <div className="flex-1">
            <TextField
              label={t('search')}
              type="search"
              autoComplete="off"
              maxLength={100}
              placeholder={t('members:searchHint')}
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
          <Button type="submit" variant="outline">
            {t('search')}
          </Button>
          <SelectField
            label={t('status')}
            value={status}
            onChange={(event) => setStatus(event.target.value as typeof status)}
          >
            <option value="">{t('members:all')}</option>
            <option value="active">{t('members:active')}</option>
            <option value="disabled">{t('members:disabled')}</option>
          </SelectField>
        </form>
        {list.isPending ? (
          <LoadingState />
        ) : list.isError && items.length === 0 ? (
          <ErrorState error={list.error} onRetry={retry} />
        ) : items.length === 0 ? (
          <EmptyState title={q === '' && status === '' ? undefined : t('noResults')} />
        ) : (
          <>
            {list.isError && <ErrorState error={list.error} onRetry={retry} />}
            <ul className="flex flex-col gap-2">
              {items.map((member) => (
                <li key={member.id}>
                  <Link
                    to={`/members/${member.id}`}
                    className="flex min-h-11 flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 hover:bg-muted"
                  >
                    <span className="min-w-0 break-words">
                      <span className="block font-semibold">{member.displayName}</span>
                      <span className="block text-sm text-muted-foreground">{member.username}</span>
                    </span>
                    <span className="text-sm font-medium">{t(`members:${member.status}`)}</span>
                  </Link>
                </li>
              ))}
            </ul>
            {list.hasNextPage && (
              <Button
                variant="outline"
                aria-disabled={list.isFetchingNextPage}
                onClick={() => {
                  if (!list.isFetchingNextPage) void list.fetchNextPage();
                }}
              >
                {t('loadMore')}
              </Button>
            )}
          </>
        )}
      </div>
    </Page>
  );
}
