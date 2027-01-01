// The live map of a branch (P2-25): every seat with the status the server gives it, on a floor plan
// or as a numbered grid. A seat opens its actions (SeatActions). The layout editor (P2-27) is not
// here.
import { minutesUsed } from '@club/api-client';
import { can, formatDuration, type components } from '@club/ui-shared';
import { useQuery } from '@tanstack/react-query';
import {
  CircleCheck,
  CircleOff,
  Lock,
  OctagonX,
  Unplug,
  UserRound,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { memo, useEffect, useState, type CSSProperties } from 'react';
import { EmptyState, ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { SelectField } from '../components/ui/select-field';
import { useT } from '../i18n';
import { cn } from '../lib/cn';
import { useOnline } from '../lib/useOnline';
import { usePreferences } from '../preferences/context';
import { allPages, useSession } from '../shared/data';
import { HostsPage } from './HostsPage';
import { SeatActions } from './SeatActions';
import { useLiveMap } from './useLiveMap';

type LiveStation = components['schemas']['LiveStation'];
type Layout = components['schemas']['Layout'];

/** How often the time used is drawn again. It is shown in whole minutes. */
const TICK_MS = 5000;

const STATUS: Record<LiveStation['status'], { icon: LucideIcon; tile: string; mark: string }> = {
  idle: {
    icon: CircleCheck,
    tile: 'border-status-idle bg-status-idle/10',
    mark: 'text-status-idle',
  },
  in_use: {
    icon: UserRound,
    tile: 'border-status-in-use bg-status-in-use/10',
    mark: 'text-status-in-use',
  },
  locked: {
    icon: Lock,
    tile: 'border-status-locked bg-status-locked/10',
    mark: 'text-status-locked',
  },
  connection_lost: {
    icon: Unplug,
    tile: 'border-status-connection-lost bg-status-connection-lost/10',
    mark: 'text-status-connection-lost',
  },
  maintenance: {
    icon: Wrench,
    tile: 'border-status-maintenance bg-status-maintenance/10',
    mark: 'text-status-maintenance',
  },
  out_of_order: {
    icon: OctagonX,
    tile: 'border-status-out-of-order bg-status-out-of-order/10',
    mark: 'text-status-out-of-order',
  },
  offline: {
    icon: CircleOff,
    tile: 'border-dashed border-status-offline',
    mark: 'text-status-offline',
  },
};

const Seat = memo(function Seat({
  station,
  minutes,
  column,
  row,
  onOpen,
}: {
  station: LiveStation;
  /** Of the session, if there is one. */
  minutes: number | undefined;
  /** On a floor plan only. */
  column?: number | undefined;
  row?: number | undefined;
  /** Absent when the operator may do nothing at a seat. */
  onOpen: ((stationId: string) => void) | undefined;
}) {
  const { t } = useT();
  const { language } = usePreferences();
  const { icon: Icon, tile, mark } = STATUS[station.status];
  const { session } = station;
  const markers = [
    station.lockMode === 'lock_off' && t('hosts:lock_off'),
    station.trialReleaseMinutes !== undefined &&
      t('hosts:trialOn', { minutes: station.trialReleaseMinutes }),
    station.staffLocked && station.status !== 'locked' && t('hosts:map.staffLocked'),
    station.blocked && t('hosts:map.blocked'),
    station.duplicate && t('hosts:map.duplicate'),
  ].filter((text): text is string => Boolean(text));
  const place: CSSProperties | undefined =
    column === undefined ? undefined : { gridColumnStart: column, gridRowStart: row };

  // Spans, not paragraphs: all of this may be the content of a button.
  const content = (
    <>
      <span className="flex items-baseline gap-1">
        <span className="text-lg font-bold">{station.number}</span>
        <span className="truncate text-muted-foreground" title={station.name}>
          {station.name}
        </span>
      </span>
      <span className="flex items-center gap-1 font-semibold">
        <Icon aria-hidden="true" className={cn('size-4 shrink-0', mark)} />
        {t(`hosts:map.status.${station.status}`)}
      </span>
      {session && (
        <>
          <span className="block truncate" title={session.displayName}>
            {session.customerKind === 'guest'
              ? t('hosts:map.guest', { name: session.displayName })
              : session.displayName}
          </span>
          {minutes !== undefined && (
            <span className="block">
              {t('hosts:map.used', { time: formatDuration(minutes, { language }) })}
            </span>
          )}
        </>
      )}
      {markers.map((text) => (
        <span key={text} className="block rounded bg-warning px-1 text-xs text-warning-foreground">
          {text}
        </span>
      ))}
    </>
  );
  const box = 'flex h-full w-full min-w-0 flex-col gap-1 p-2 text-left';

  return (
    <li style={place} className={cn('min-w-0 rounded-md border-2 text-sm', tile)}>
      {onOpen ? (
        <button
          type="button"
          aria-haspopup="dialog"
          className={cn(box, 'cursor-pointer rounded-md hover:bg-muted/50')}
          onClick={() => onOpen(station.stationId)}
        >
          {content}
        </button>
      ) : (
        <div className={box}>{content}</div>
      )}
    </li>
  );
});

/** Puts each seat of the plan in its cell; the others, and a second one in a cell, are left over. */
function arrange(layout: Layout, stations: readonly LiveStation[]) {
  const items = new Map(layout.items.map((item) => [item.stationId, item]));
  const taken = new Set<string>();
  const placed: { station: LiveStation; x: number; y: number }[] = [];
  const rest: LiveStation[] = [];
  for (const station of stations) {
    const item = items.get(station.stationId);
    const cell = item && `${item.x},${item.y}`;
    if (!item || !cell || taken.has(cell)) {
      rest.push(station);
      continue;
    }
    taken.add(cell);
    placed.push({ station, x: item.x, y: item.y });
  }
  const left = Math.min(...placed.map((seat) => seat.x));
  const top = Math.min(...placed.map((seat) => seat.y));
  return {
    placed: placed.map(({ station, x, y }) => ({
      station,
      column: x - left + 1,
      row: y - top + 1,
    })),
    columns: Math.max(0, ...placed.map((seat) => seat.x - left + 1)),
    rest,
  };
}

function useTick() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((tick) => tick + 1), TICK_MS);
    return () => clearInterval(timer);
  }, []);
}

function Floor({ branchId }: { branchId: string }) {
  const { t } = useT();
  const { auth, me } = useSession();
  const online = useOnline();
  const { map, stations, synced, lost, refused, error } = useLiveMap(branchId);
  const layouts = useQuery({
    queryKey: ['hosts', branchId, 'layouts'],
    queryFn: () =>
      allPages<Layout>((query) =>
        auth.client.request('get', '/branches/{branchId}/layouts', { path: { branchId }, query }),
      ),
  });
  /** A layout's id, or '' for the numbered grid. Undefined: the first layout. */
  const [chosen, setChosen] = useState<string>();
  /** The seat whose actions are open. */
  const [selected, setSelected] = useState<string>();
  const mayAct =
    can(me.permissions, 'sessions.manage', { branchId }) ||
    can(me.permissions, 'hosts.control', { branchId });
  useTick();

  // Only the first time: asking again after a failure must not take the seats away.
  const layoutsFailed = layouts.isError || (layouts.isPending && layouts.errorUpdateCount > 0);
  if (!stations || (layouts.isPending && !layoutsFailed)) {
    return error ? (
      <ErrorState error={error} onRetry={() => void map.reload()} />
    ) : (
      <LoadingState />
    );
  }

  const live = synced && online;
  const warning = !online
    ? 'hosts:map.stale'
    : refused
      ? 'hosts:map.refused'
      : error
        ? 'hosts:map.loadFailed'
        : lost
          ? 'hosts:map.stale'
          : 'hosts:map.connecting';
  const layout =
    chosen === ''
      ? undefined
      : (layouts.data?.find((other) => other.id === chosen) ?? layouts.data?.[0]);
  const plan = layout && arrange(layout, stations);
  const now = map.serverNow() ?? 0;
  const seat = (station: LiveStation, column?: number, row?: number) => (
    <Seat
      key={station.stationId}
      station={station}
      minutes={station.session && minutesUsed(station.session.startedAt, now)}
      column={column}
      row={row}
      onOpen={mayAct ? setSelected : undefined}
    />
  );
  const grid = (seats: readonly LiveStation[], label: string) => (
    <ul
      aria-label={label}
      className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] items-start gap-2"
    >
      {seats.map((station) => seat(station))}
    </ul>
  );

  return (
    <>
      {/* A warning stays in sight however far the seats are scrolled (see styles.css). */}
      <div
        role="status"
        data-sticky-warning={live ? undefined : true}
        className={cn(!live && 'sticky top-0 z-10 bg-background py-1')}
      >
        <p
          className={cn(
            'rounded-md px-3 py-2 text-sm font-medium',
            live ? 'bg-muted' : 'bg-warning text-warning-foreground',
          )}
        >
          {t(live ? 'hosts:map.live' : warning)}
        </p>
      </div>
      {layoutsFailed && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm font-medium">
          <p>{t('hosts:map.layoutsFailed')}</p>
          <Button variant="outline" onClick={() => void layouts.refetch()}>
            {t('retry')}
          </Button>
        </div>
      )}
      {!!layouts.data?.length && (
        <div className="max-w-xs">
          <SelectField
            label={t('hosts:map.view')}
            className="w-full"
            value={layout?.id ?? ''}
            onChange={(event) => setChosen(event.target.value)}
          >
            {layouts.data.map((other) => (
              <option key={other.id} value={other.id}>
                {t('hosts:map.floor', { name: other.name })}
              </option>
            ))}
            <option value="">{t('hosts:map.numbered')}</option>
          </SelectField>
        </div>
      )}
      {stations.length === 0 ? (
        <EmptyState>{t('hosts:noSeats')}</EmptyState>
      ) : !plan ? (
        grid(stations, t('hosts:map.seats'))
      ) : (
        <>
          {plan.placed.length > 0 && (
            // Scrolls by itself, also with the keyboard, so the page never moves sideways.
            <div
              role="region"
              aria-label={t('hosts:map.floor', { name: layout.name })}
              tabIndex={0}
              className="max-w-full overflow-auto pb-2"
            >
              <ul
                className="grid w-max auto-rows-[minmax(7rem,auto)] gap-2"
                style={{ gridTemplateColumns: `repeat(${plan.columns}, 8.5rem)` }}
              >
                {plan.placed.map(({ station, column, row }) => seat(station, column, row))}
              </ul>
            </div>
          )}
          {plan.rest.length > 0 && (
            <>
              <h2 className="text-lg font-semibold">{t('hosts:map.unplaced')}</h2>
              {grid(plan.rest, t('hosts:map.unplaced'))}
            </>
          )}
        </>
      )}
      {selected !== undefined && mayAct && (
        <SeatActions
          branchId={branchId}
          station={stations.find((station) => station.stationId === selected)}
          warning={live ? undefined : t(warning)}
          reload={() => void map.reload()}
          onClose={() => setSelected(undefined)}
        />
      )}
    </>
  );
}

export function LiveMapPage() {
  const { t } = useT();
  return (
    <HostsPage title={t('hosts:map.title')} wide>
      {(branchId) => <Floor branchId={branchId} />}
    </HostsPage>
  );
}
