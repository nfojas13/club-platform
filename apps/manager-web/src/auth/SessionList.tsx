import { ApiError } from '@club/api-client';
import { formatDateTime, type components } from '@club/ui-shared';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { useT } from '../i18n';
import type { CurrentOperator } from '../operator/context';
import { usePreferences } from '../preferences/context';
import { SignOutButton } from './AccountControls';
import type { AuthStore } from './store';

type OperatorSession = components['schemas']['OperatorSession'];

const KEY = ['auth', 'sessions'];

export function SessionList({ auth, operator }: { auth: AuthStore; operator: CurrentOperator }) {
  const { t } = useT();
  const { language } = usePreferences();
  const queryClient = useQueryClient();
  const [outcome, setOutcome] = useState<
    'sessionEndedOk' | 'sessionAlreadyEnded' | 'sessionEndFailed'
  >();

  const sessions = useInfiniteQuery({
    queryKey: KEY,
    queryFn: ({ pageParam }) =>
      auth.client.request('get', '/auth/sessions', {
        query: pageParam === undefined ? {} : { cursor: pageParam },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.page.nextCursor,
  });

  // A ref, because the button stays enabled for the browser and a double click is quicker than a render.
  const ending = useRef(false);
  const end = useMutation({
    mutationFn: (sessionId: string) =>
      auth.client.request('delete', '/auth/sessions/{sessionId}', { path: { sessionId } }),
    onMutate: () => setOutcome(undefined),
    onSuccess: () => setOutcome('sessionEndedOk'),
    onError: (error) =>
      setOutcome(
        error instanceof ApiError && error.status === 404
          ? 'sessionAlreadyEnded'
          : 'sessionEndFailed',
      ),
    // Whatever happened, the server's list is the truth.
    onSettled: () => {
      ending.current = false;
      return queryClient.invalidateQueries({ queryKey: KEY });
    },
  });

  const time = (value: string) =>
    formatDateTime(value, { language, timeZone: operator.organization.timeZone });
  const appName = (app: string) =>
    app === 'manager_web' ? t('auth:appWeb') : app === 'manager_mobile' ? t('auth:appMobile') : app;

  function row(session: OperatorSession) {
    const device = session.deviceLabel ?? t('auth:unknownDevice');
    const current = session.current === true || session.id === operator.sessionId;
    return (
      <li
        key={session.id}
        className="flex flex-col gap-2 rounded-md border border-border p-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="min-w-0 text-sm">
          <p className="font-semibold break-words">
            {device}
            {current && (
              <span className="ml-2 rounded-md bg-muted px-2 py-0.5 font-medium">
                {t('auth:thisDevice')}
              </span>
            )}
          </p>
          <p className="text-muted-foreground">{appName(session.app)}</p>
          <p className="text-muted-foreground">
            {t('auth:created', { time: time(session.createdAt) })}
          </p>
          {session.lastUsedAt && (
            <p className="text-muted-foreground">
              {t('auth:lastUsed', { time: time(session.lastUsedAt) })}
            </p>
          )}
          <p className="text-muted-foreground">
            {t('auth:expires', { time: time(session.absoluteExpiresAt) })}
          </p>
        </div>
        {current ? (
          <SignOutButton auth={auth} />
        ) : (
          <Button
            variant="outline"
            aria-disabled={end.isPending}
            aria-label={t('auth:endNamedSession', { device, time: time(session.createdAt) })}
            onClick={() => {
              if (ending.current) return;
              ending.current = true;
              end.mutate(session.id);
            }}
          >
            {t('auth:endSession')}
          </Button>
        )}
      </li>
    );
  }

  const items = sessions.data?.pages.flatMap((page) => page.items) ?? [];
  const retry = () => void sessions.refetch();

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">{t('auth:sessions')}</h2>
      <p role="status" className="text-sm font-medium">
        {outcome && t(`auth:${outcome}`)}
      </p>
      {sessions.isPending ? (
        <LoadingState />
      ) : sessions.isError && items.length === 0 ? (
        <ErrorState error={sessions.error} onRetry={retry} />
      ) : items.length === 0 ? (
        <EmptyState>{t('auth:noSessions')}</EmptyState>
      ) : (
        <>
          <ul className="flex flex-col gap-2">{items.map(row)}</ul>
          {sessions.isError && <ErrorState error={sessions.error} onRetry={retry} />}
          {sessions.hasNextPage && (
            <Button
              variant="outline"
              disabled={sessions.isFetchingNextPage}
              onClick={() => void sessions.fetchNextPage()}
            >
              {t('loadMore')}
            </Button>
          )}
        </>
      )}
    </section>
  );
}
