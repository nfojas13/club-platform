import type { LiveStation, SessionEndReason } from '@club/contracts';
import { mapStatus } from '@club/domain';
import type { Logger } from 'pino';
import { z } from 'zod';
import type {
  MapRead,
  MapRequest,
  MapSeatRow,
  MapSessionRow,
} from '../../db/live-map-repository.js';
import { entityId, serverEvent, type MapSignals, type MapSockets } from '../realtime/index.js';

/** A round does not start sooner than this after the start of the last one. */
export const MIN_ROUND_MS = 200;
/** How long after a failed round its signals are read again. */
export const RETRY_MS = 500;
/** A signal not served this long after it came closes the subscribers: the map may be wrong. */
export const SIGNAL_LIMIT_MS = 3_000;
/** A database clock this far behind the last stamp starts the stamps again. */
const CLOCK_BACK_MS = 1_000;
/** A timer must not fire just before the duplicate flag ends. */
const DUPLICATE_MARGIN_MS = 20;

const signal = z.strictObject({
  branchId: entityId,
  stationId: entityId,
  sessionId: entityId.optional(),
});

export interface MapView {
  readonly serverTime: string;
  readonly stations: LiveStation[];
}

export interface MapReaderDeps {
  readonly read: (request: MapRequest) => Promise<MapRead>;
  /** `LiveHosts.answers`. */
  readonly connected: (deviceId: string) => boolean;
  readonly sockets: MapSockets;
  readonly logger: Logger;
}

/** What waits to be read, with when it first came (`performance.now`). */
interface Waiting {
  readonly stations: Map<string, { since: number; branchId: string }>;
  readonly devices: Map<string, { since: number }>;
  readonly sessions: Map<string, { since: number; branchId: string }>;
}

interface Asked {
  readonly branchId: string;
  readonly resolve: (view: MapView) => void;
  readonly reject: (error: unknown) => void;
}

const nothing = (): Waiting => ({ stations: new Map(), devices: new Map(), sessions: new Map() });

/**
 * The one reader of the live map in the API process (ADR 0019). It works in rounds, one at a time,
 * so each is at least as new as the one before and an older state never follows a newer one.
 */
export class MapReader implements MapSignals {
  #waiting = nothing();
  /** The signals of the round that runs now. */
  #reading = nothing();
  #asked: Asked[] = [];
  #running = false;
  #stopped = false;
  #lastStart = -Infinity;
  #notBefore = -Infinity;
  #lastStamp = 0;
  /** Counts the losses of the LISTEN connection: the signals of before one are dropped. */
  #losses = 0;
  #next: NodeJS.Timeout | undefined;
  #watchdog: NodeJS.Timeout | undefined;
  /** One per seat whose PC is marked as a duplicate: no commit says that the mark ended. */
  readonly #duplicates = new Map<string, NodeJS.Timeout>();

  constructor(private readonly deps: MapReaderDeps) {}

  /** The whole map of a branch, from the next round. */
  map(branchId: string): Promise<MapView> {
    return new Promise((resolve, reject) => {
      if (this.#stopped) return reject(new Error('the live map is stopped'));
      this.#asked.push({ branchId, resolve, reject });
      this.#schedule();
    });
  }

  notification(payload: string): void {
    let parsed;
    try {
      parsed = signal.safeParse(JSON.parse(payload));
    } catch {
      parsed = undefined;
    }
    if (parsed?.success !== true) {
      this.deps.logger.warn({ event: 'map_bad_notification' }, 'notification ignored');
      return;
    }
    const { branchId, stationId, sessionId } = parsed.data;
    if (this.#stopped || !this.deps.sockets.mapSubscribed(branchId)) return;
    const since = performance.now();
    keep(this.#waiting.stations, stationId, { since, branchId });
    if (sessionId !== undefined) keep(this.#waiting.sessions, sessionId, { since, branchId });
    this.#watch();
    this.#schedule();
  }

  /** Something no commit says changed about a PC: its connection, or its duplicate mark. */
  device(deviceId: string): void {
    if (this.#stopped) return;
    keep(this.#waiting.devices, deviceId, { since: performance.now() });
    this.#watch();
    this.#schedule();
  }

  lost(): void {
    this.#losses += 1;
    this.#waiting = nothing();
    this.#reading = nothing();
    this.#watch();
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#next);
    clearTimeout(this.#watchdog);
    for (const timer of this.#duplicates.values()) clearTimeout(timer);
    this.#duplicates.clear();
    const asked = this.#asked.splice(0);
    for (const { reject } of asked) reject(new Error('the live map is stopped'));
  }

  #schedule(): void {
    if (this.#stopped || this.#running || this.#next !== undefined) return;
    const { stations, devices, sessions } = this.#waiting;
    if (this.#asked.length + stations.size + devices.size + sessions.size === 0) return;
    const at = Math.max(this.#lastStart + MIN_ROUND_MS, this.#notBefore);
    // A timer also for "now": the notifications of one commit arrive together.
    this.#next = setTimeout(
      () => {
        this.#next = undefined;
        void this.#round();
      },
      Math.max(0, at - performance.now()),
    );
  }

  async #round(): Promise<void> {
    this.#running = true;
    this.#lastStart = performance.now();
    const losses = this.#losses;
    const asked = this.#asked.splice(0);
    const taken = this.#waiting;
    this.#waiting = nothing();
    this.#reading = taken;
    try {
      const read = await this.deps.read({
        stationIds: [...taken.stations.keys()],
        deviceIds: [...taken.devices.keys()],
        sessionIds: [...taken.sessions.keys()],
        branchIds: [...new Set(asked.map((a) => a.branchId))],
      });
      if (this.#stopped) throw new Error('the live map is stopped');
      // From here to the end nothing is awaited: what is asked of `connected` is what is sent.
      this.#send(read, taken, asked);
    } catch (err) {
      this.deps.logger.warn({ err }, 'live map read failed');
      for (const { reject } of asked) reject(err);
      this.#notBefore = performance.now() + RETRY_MS;
      if (losses === this.#losses) this.#putBack(taken);
    } finally {
      this.#reading = nothing();
      this.#running = false;
      this.#watch();
      this.#schedule();
    }
  }

  #putBack(taken: Waiting): void {
    for (const part of ['stations', 'devices', 'sessions'] as const) {
      const waiting = this.#waiting[part] as Map<string, { since: number }>;
      for (const [id, value] of taken[part]) {
        const later = waiting.get(id);
        waiting.set(id, { ...value, since: Math.min(value.since, later?.since ?? value.since) });
      }
    }
  }

  #send(read: MapRead, taken: Waiting, asked: readonly Asked[]): void {
    let stamp = Math.max(read.now, this.#lastStamp + 1);
    if (read.now < this.#lastStamp - CLOCK_BACK_MS) {
      this.deps.logger.warn({ event: 'map_clock_back' }, 'the database clock went back');
      this.deps.sockets.closeMap();
      stamp = read.now;
    }
    this.#lastStamp = stamp;
    const occurredAt = new Date(stamp).toISOString();

    const stations = read.seats.map((row) => ({ row, station: this.#station(row) }));
    for (const { branchId, resolve } of asked) {
      resolve({
        serverTime: occurredAt,
        stations: stations
          .filter(({ row }) => row.branchId === branchId && !row.retired)
          .map(({ station }) => station),
      });
    }
    const found = new Set<string>();
    for (const { row, station } of stations) {
      found.add(row.stationId);
      const signalled =
        taken.stations.has(row.stationId) ||
        (row.deviceId !== null && taken.devices.has(row.deviceId));
      if (!signalled) continue;
      const data = { station, removed: row.retired };
      this.deps.sockets.publishMap(
        row.branchId,
        serverEvent('station.updated', data, row.branchId, occurredAt),
      );
    }
    for (const stationId of taken.stations.keys()) {
      if (!found.has(stationId)) {
        this.deps.logger.warn({ event: 'map_unknown_seat', stationId }, 'signal dropped');
      }
    }
    for (const session of read.sessions) {
      this.deps.sockets.publishMap(
        session.branchId,
        serverEvent('session.updated', sessionData(session), session.branchId, occurredAt),
      );
    }
  }

  #station(row: MapSeatRow): LiveStation {
    const duplicateMs = row.duplicateLeftMs ?? 0;
    this.#untilUnmarked(row, duplicateMs);
    return {
      stationId: row.stationId,
      number: row.number,
      name: row.name,
      ...(row.hostGroupId === null ? {} : { hostGroupId: row.hostGroupId }),
      status: mapStatus({
        serviceState: row.serviceState,
        connected: row.deviceId !== null && this.deps.connected(row.deviceId),
        session: row.session?.status,
        staffLocked: row.staffLocked,
      }),
      staffLocked: row.staffLocked,
      blocked: row.deviceStatus === 'blocked',
      duplicate: duplicateMs > 0,
      ...(row.session === null ? {} : { session: row.session }),
      ...(row.clientVersion === null ? {} : { clientVersion: row.clientVersion }),
      version: row.version,
      lockMode: row.lockMode,
      ...(row.trialReleaseMinutes === null ? {} : { trialReleaseMinutes: row.trialReleaseMinutes }),
    };
  }

  /** Every read sets the seat's timer anew. */
  #untilUnmarked({ stationId, deviceId }: MapSeatRow, leftMs: number): void {
    clearTimeout(this.#duplicates.get(stationId));
    this.#duplicates.delete(stationId);
    if (deviceId === null || leftMs <= 0) return;
    this.#duplicates.set(
      stationId,
      setTimeout(
        () => {
          this.#duplicates.delete(stationId);
          this.device(deviceId);
        },
        Math.ceil(leftMs) + DUPLICATE_MARGIN_MS,
      ),
    );
  }

  /** Sets the timer of the oldest signal that is not served. */
  #watch(): void {
    clearTimeout(this.#watchdog);
    if (this.#stopped) return;
    let oldest = Infinity;
    for (const { since } of this.#unserved()) oldest = Math.min(oldest, since);
    if (oldest === Infinity) return;
    this.#watchdog = setTimeout(
      () => this.#overdue(),
      Math.max(0, oldest + SIGNAL_LIMIT_MS - performance.now()),
    );
  }

  *#unserved(): Generator<{ since: number; branchId?: string }> {
    for (const { stations, devices, sessions } of [this.#waiting, this.#reading]) {
      yield* stations.values();
      yield* devices.values();
      yield* sessions.values();
    }
  }

  #overdue(): void {
    const branches = new Set<string | undefined>();
    const limit = performance.now() - SIGNAL_LIMIT_MS;
    for (const value of this.#unserved()) {
      if (value.since > limit) continue;
      branches.add(value.branchId);
      // Once: the signal stays and is read when the database answers.
      value.since = Infinity;
    }
    if (branches.size > 0) {
      this.deps.logger.warn({ event: 'map_signal_overdue' }, 'live map signal not served in time');
      // A PC's signal does not say the branch: then every map may be wrong.
      if (branches.has(undefined)) this.deps.sockets.closeMap();
      else for (const branchId of branches) this.deps.sockets.closeMap(branchId);
    }
    this.#watch();
  }
}

/**
 * Keeps the time of the first of several signals for the same thing. One that was already counted as
 * overdue (`Infinity`) gives way, so that the new signal is watched again.
 */
function keep<T extends { since: number }>(map: Map<string, T>, id: string, value: T): void {
  const before = map.get(id);
  const counted = before === undefined || before.since === Infinity;
  map.set(id, counted ? value : { ...value, since: before.since });
}

/** Every field that has a value, as the contract asks. */
function sessionData(session: MapSessionRow) {
  const { pendingSince, endedAt, endReason } = session;
  return {
    sessionId: session.id,
    stationId: session.stationId,
    status: session.status,
    customerKind: session.customerKind,
    displayName: session.displayName,
    startedAt: session.startedAt,
    version: session.version,
    ...(pendingSince === null ? {} : { pendingSince }),
    ...(endedAt === null ? {} : { endedAt }),
    ...(endReason === null ? {} : { endReason: endReason as SessionEndReason }),
  };
}
