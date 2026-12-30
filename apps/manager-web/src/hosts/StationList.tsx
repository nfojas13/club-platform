import { Link, useLocation } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../components/states';
import { useT } from '../i18n';
import { NoticeRegion } from '../shared/parts';
import { useHostGroups, useStations, type Station } from './data';
import { HostsPage } from './HostsPage';

export function StationList() {
  return <HostsPage>{(branchId) => <Seats branchId={branchId} />}</HostsPage>;
}

/** What is not as usual about a seat, in words. */
function useFacts() {
  const { t } = useT();
  return (station: Station) => [
    ...(station.serviceState === 'in_service' ? [] : [t(`hosts:${station.serviceState}`)]),
    ...(station.lockMode === 'follow_image' ? [] : [t(`hosts:${station.lockMode}`)]),
    ...(station.trialReleaseMinutes === undefined
      ? []
      : [t('hosts:trialOn', { minutes: station.trialReleaseMinutes })]),
    ...(station.deviceId ? [] : [t('hosts:noPc')]),
  ];
}

function Seats({ branchId }: { branchId: string }) {
  const { t } = useT();
  const stations = useStations(branchId);
  const groups = useHostGroups(branchId);
  const facts = useFacts();
  const removed = (useLocation().state as { removed?: boolean } | null)?.removed;
  const groupName = (id?: string) => groups.data?.find((group) => group.id === id)?.name;
  const failed = stations.error ?? groups.error;
  const items = [...(stations.data ?? [])].sort((a, b) => a.number - b.number);

  return (
    <>
      <NoticeRegion notice={removed ? { text: t('hosts:seatRemoved') } : undefined} />
      {failed && (
        <ErrorState
          error={failed}
          onRetry={() => void Promise.all([stations.refetch(), groups.refetch()])}
        />
      )}
      {!stations.data ? (
        !failed && <LoadingState />
      ) : items.length === 0 ? (
        <EmptyState>{t('hosts:noSeats')}</EmptyState>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((station) => (
            <li key={station.id}>
              <Link
                to={`/pcs/seats/${station.id}`}
                className="flex min-h-11 flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 hover:bg-muted"
              >
                <span className="min-w-0 break-words">
                  <span className="block font-semibold">{station.name}</span>
                  <span className="block text-sm text-muted-foreground">
                    {[t('hosts:seat', { number: station.number }), groupName(station.hostGroupId)]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
                <span className="text-sm font-medium">{facts(station).join(' · ')}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
