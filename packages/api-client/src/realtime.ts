// The live connection: reconnects with backoff and tells the app when to load its data again.
import { isKnownEvent, type EventEnvelope, type KnownEvent } from '@club/contracts';
import { SignedOutError } from './errors.js';
import { systemClock, type Clock } from './platform.js';
import type { Session } from './session.js';
import { requireSecureUrl } from './url.js';

export interface SocketLike {
  /* eslint-disable @typescript-eslint/no-explicit-any -- the platform's own event objects */
  onopen: ((event: any) => void) | null;
  onmessage: ((event: any) => void) | null;
  onclose: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  /* eslint-enable @typescript-eslint/no-explicit-any */
  send(data: string): void;
  close(): void;
}

export type RealtimeStatus = 'connecting' | 'open' | 'offline' | 'stopped';

export interface RealtimeOptions {
  session: Session;
  /** `wss://host/ws/v1/manager`. No user, query or fragment; never a token. */
  url: string;
  /** Development only: lets the url be ws to a host other than localhost. */
  allowInsecure?: boolean;
  /**
   * The first messages of a connection: the token, then the subscriptions. Called on every
   * connection. The contract does not define these messages yet (P1-21).
   */
  openingMessages: (accessToken: string) => readonly string[];
  createSocket?: (url: string) => SocketLike;
  onEvent: (event: KnownEvent) => void;
  /** Events may have been missed: load the live data again over REST. Fires on every connection. */
  onResync: () => void;
  onStatus?: (status: RealtimeStatus) => void;
  clock?: Clock;
  random?: () => number;
}

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;
/** Open this long counts as working, so the backoff starts over. */
const STABLE_MS = 10_000;

const platformSocket = (url: string): SocketLike => {
  const { WebSocket } = globalThis as unknown as { WebSocket: new (url: string) => SocketLike };
  return new WebSocket(url);
};

function parseEvent(data: unknown): EventEnvelope | undefined {
  if (typeof data !== 'string') return undefined;
  try {
    const event = JSON.parse(data) as Partial<EventEnvelope> | null;
    return typeof event?.type === 'string' && typeof event.data === 'object'
      ? (event as EventEnvelope)
      : undefined;
  } catch {
    return undefined;
  }
}

/** A screen's callback must not stop the connection. */
function quietly(work: () => void): void {
  try {
    work();
  } catch {
    // Nothing to do, and nothing safe to log.
  }
}

/**
 * Call `start` once signed in. It stops by itself when the session ends or is replaced, and `start`
 * may be called again at once, also from inside a session listener.
 */
export function createRealtime(options: RealtimeOptions) {
  const { session, url, openingMessages, onEvent, onResync, onStatus } = options;
  requireSecureUrl(url, 'wss', 'ws', options.allowInsecure ?? false);
  const createSocket = options.createSocket ?? platformSocket;
  const clock = options.clock ?? systemClock;
  const random = options.random ?? Math.random;

  let status: RealtimeStatus = 'stopped';
  let socket: SocketLike | undefined;
  let retryTimer: unknown;
  let stableTimer: unknown;
  let failures = 0;
  /** A stopped or replaced attempt sees that this moved on. */
  let generation = 0;
  let unsubscribe: (() => void) | undefined;
  /** The session this run belongs to. */
  let startedEpoch = 0;

  function setStatus(next: RealtimeStatus): void {
    if (status === next) return;
    status = next;
    quietly(() => onStatus?.(next));
  }

  function drop(): void {
    generation += 1;
    clock.clearTimeout(retryTimer);
    clock.clearTimeout(stableTimer);
    const old = socket;
    socket = undefined;
    if (old === undefined) return;
    old.onopen = old.onmessage = old.onclose = null;
    old.onerror = () => undefined;
    quietly(() => old.close());
  }

  function retry(): void {
    drop();
    const mine = generation;
    setStatus('offline');
    // `onStatus` may have stopped or restarted us.
    if (mine !== generation) return;
    const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** failures);
    failures += 1;
    // Half fixed, half random, so that many apps do not return at the same moment.
    retryTimer = clock.setTimeout(run, ceiling / 2 + (random() * ceiling) / 2);
  }

  function run(): void {
    connect().catch(retry);
  }

  async function connect(): Promise<void> {
    const mine = ++generation;
    setStatus('connecting');
    if (mine !== generation) return;
    let token: string;
    let next: SocketLike;
    try {
      // Once per run of failures; more would rotate the session for a server that is just down.
      token = await session.socketToken(failures === 1);
      if (mine !== generation) return;
      next = createSocket(url);
    } catch (error) {
      if (mine !== generation) return;
      if (error instanceof SignedOutError) stop();
      else retry();
      return;
    }
    socket = next;
    next.onopen = () => {
      try {
        for (const message of openingMessages(token)) next.send(message);
      } catch {
        retry();
        return;
      }
      setStatus('open');
      if (mine !== generation) return;
      stableTimer = clock.setTimeout(() => {
        failures = 0;
      }, STABLE_MS);
      quietly(onResync);
    };
    next.onmessage = (message: { data: unknown }) => {
      const event = parseEvent(message.data);
      if (event === undefined) return;
      failures = 0;
      if (!isKnownEvent(event)) return;
      if (event.type === 'operator_session.revoked') {
        session.revoked(event.data.sessionId).catch(() => undefined);
      }
      quietly(() => onEvent(event));
    };
    next.onclose = retry;
    // A close follows every error.
    next.onerror = () => undefined;
  }

  function start(): void {
    if (unsubscribe !== undefined) {
      if (startedEpoch === session.epoch) return;
      // Started for an earlier session, whose end we have not been told about yet.
      stop();
      if (unsubscribe !== undefined) return;
    }
    startedEpoch = session.epoch;
    failures = 0;
    unsubscribe = session.subscribe((event) => {
      if (event.type !== 'signed_in' && session.epoch !== startedEpoch) stop();
    });
    run();
  }

  function stop(): void {
    unsubscribe?.();
    unsubscribe = undefined;
    drop();
    setStatus('stopped');
  }

  /** When the app comes to the front or the network returns: do not wait out the backoff. */
  function reconnectNow(): void {
    if (unsubscribe === undefined) return;
    drop();
    failures = 0;
    run();
  }

  return {
    start,
    stop,
    reconnectNow,
    get status(): RealtimeStatus {
      return status;
    },
  };
}
