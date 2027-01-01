// The state of one branch's live map: the snapshot from REST with the events of `branch:{id}:map`
// merged into it (contracts README, ADR 0019). Web and mobile show what this holds.
import type { KnownEvent, LiveMap, LiveStation } from '@club/contracts';
import { ApiError } from './errors.js';
import type { Clock } from './platform.js';
import { systemClock } from './platform.js';
import type { RealtimeStatus } from './realtime.js';

/** A failed load is tried again after this long. */
const RETRY_LOAD_MS = 5000;

export interface LiveMapSnapshot {
  /** By seat number. Undefined until the first load. */
  readonly stations: readonly LiveStation[] | undefined;
  /** Loaded since the subscription was confirmed, and connected ever since. */
  readonly synced: boolean;
  /** The live connection was lost and the map has not caught up since. */
  readonly lost: boolean;
  /** The server does not send this map's events. */
  readonly refused: boolean;
  /** Why the latest load failed. */
  readonly error: unknown;
}

export interface LiveMapOptions {
  branchId: string;
  load: () => Promise<LiveMap>;
  /** Milliseconds that never jump with the wall clock, for example `performance.now()`. */
  monotonic: () => number;
  /** For the retry timer. */
  clock?: Clock;
}

export const liveMapTopic = (branchId: string) => `branch:${branchId}:map`;

export function createLiveMap({ branchId, load, monotonic, clock = systemClock }: LiveMapOptions) {
  const listeners = new Set<() => void>();
  let stations: Map<string, LiveStation> | undefined;
  /** The `serverTime` of the loaded map: older events are already in it. */
  let loadedAt = 0;
  /** The `occurredAt` of the newest event applied to each seat. */
  const applied = new Map<string, number>();
  /** The server's time at a moment of our monotonic clock. */
  let anchor: { server: number; at: number } | undefined;
  /** Events that arrived while a load was under way, to apply on top of its answer. */
  let waiting: KnownEvent[] | undefined;
  let latestLoad = 0;
  let connected = false;
  let fresh = false;
  let lost = false;
  let refused = false;
  let error: unknown;
  let retry: unknown;
  let stopped = false;
  let snapshot: LiveMapSnapshot = {
    stations: undefined,
    synced: false,
    lost,
    refused,
    error,
  };

  function publish(seatsChanged = false): void {
    snapshot = {
      stations: seatsChanged
        ? stations && [...stations.values()].sort((a, b) => a.number - b.number)
        : snapshot.stations,
      synced: connected && fresh && !refused,
      lost,
      refused,
      error,
    };
    for (const listener of listeners) listener();
  }

  const serverNow = () => anchor && anchor.server + (monotonic() - anchor.at);

  /** Whether the seats changed. */
  function apply(event: KnownEvent): boolean {
    if (stations === undefined || event.branchId !== branchId) return false;
    if (event.type === 'station.updated') {
      // A seat's status changes without its version, so the time decides.
      const at = Date.parse(event.occurredAt);
      const { station, removed } = event.data;
      if (!(at > loadedAt) || at < (applied.get(station.stationId) ?? 0)) return false;
      applied.set(station.stationId, at);
      if (at > (serverNow() ?? 0)) anchor = { server: at, at: monotonic() };
      if (removed) return stations.delete(station.stationId);
      stations.set(station.stationId, station);
      return true;
    }
    if (event.type === 'session.updated') {
      // Who sits where and the seat's status come with `station.updated`; this only brings the
      // session already shown up to date.
      const { sessionId, stationId, version, status, displayName, customerKind, startedAt } =
        event.data;
      const station = stations.get(stationId);
      const session = station?.session;
      if (!station || session?.id !== sessionId || version <= session.version) return false;
      if (status === 'ended') return false;
      stations.set(stationId, {
        ...station,
        session: {
          ...session,
          version,
          startedAt,
          ...(status === undefined ? {} : { status }),
          ...(displayName === undefined ? {} : { displayName }),
          ...(customerKind === undefined ? {} : { customerKind }),
        },
      });
      return true;
    }
    return false;
  }

  /** Replaces the whole map. */
  async function reload(): Promise<void> {
    const mine = ++latestLoad;
    clock.clearTimeout(retry);
    waiting = [];
    let map: LiveMap;
    try {
      map = await load();
    } catch (failure) {
      if (stopped || mine !== latestLoad) return;
      waiting = undefined;
      error = failure;
      fresh = false;
      // Who sat where is not kept from someone the server refuses. While it refuses the events, a
      // map that cannot be read again cannot be shown either.
      const forbidden = failure instanceof ApiError && failure.status === 403;
      if (forbidden || refused) stations = undefined;
      // Asking again does not change a refusal.
      const final = failure instanceof ApiError && failure.status < 500 && failure.status !== 429;
      if (!final) retry = clock.setTimeout(() => void reload(), RETRY_LOAD_MS);
      publish(true);
      return;
    }
    if (stopped || mine !== latestLoad) return;
    stations = new Map(map.stations.map((station) => [station.stationId, station]));
    loadedAt = Date.parse(map.serverTime);
    anchor = { server: loadedAt, at: monotonic() };
    applied.clear();
    for (const event of waiting ?? []) apply(event);
    waiting = undefined;
    error = undefined;
    if (connected) {
      fresh = true;
      lost = false;
    }
    publish(true);
  }

  return {
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    /** The server's time now, counted from its last word with the monotonic clock. */
    serverNow,
    /** Shows the map even while the live connection is not up. */
    start: (): void => {
      stopped = false;
      void reload();
    },
    stop: (): void => {
      stopped = true;
      clock.clearTimeout(retry);
    },
    reload,
    /** The server confirmed the topic: events may have been missed. */
    resync: (): void => {
      refused = false;
      connected = true;
      fresh = false;
      publish();
      void reload();
    },
    connection: (status: RealtimeStatus): void => {
      if (status === 'open') return;
      connected = false;
      fresh = false;
      refused = false;
      if (status === 'offline') lost = true;
      publish();
    },
    /**
     * The server refuses the topic, until a later `resync`. The map is dropped and asked for
     * again: only what the server still gives over REST is shown.
     */
    refuse: (): void => {
      // Refused once more: the map read since the first refusal stays while it is read again.
      const again = refused;
      refused = true;
      connected = false;
      fresh = false;
      if (!again) stations = undefined;
      publish(true);
      void reload();
    },
    event: (event: KnownEvent): void => {
      waiting?.push(event);
      if (apply(event)) publish(true);
    },
  };
}

/** Whole minutes from the start of a session to the server's time now. */
export function minutesUsed(startedAt: string, serverNow: number): number {
  return Math.max(0, Math.floor((serverNow - Date.parse(startedAt)) / 60_000));
}
