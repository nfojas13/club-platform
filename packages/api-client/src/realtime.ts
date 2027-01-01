// The live connection (contracts README, "WebSocket protocol"): authenticates, subscribes,
// reconnects with backoff and tells the app when to load its data again.
import {
  isKnownEvent,
  SOCKET_CLOSE,
  SOCKET_LIMITS,
  type AuthenticateRequest,
  type EventEnvelope,
  type HeartbeatRequest,
  type KnownEvent,
  type RefusedTopic,
  type SubscribeRequest,
} from '@club/contracts';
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
  createSocket?: (url: string) => SocketLike;
  onEvent: (event: KnownEvent) => void;
  /**
   * Events may have been missed: load the live data again over REST. Fires on every connection,
   * once the server has confirmed the topics, and again when it confirms a change of them.
   * `refused`: the topics that same answer refused, which are therefore not confirmed.
   */
  onResync: (refused: readonly RefusedTopic[]) => void;
  /** Topics the server will not send events for: on a subscribe, or when access is taken away. */
  onRefused?: (refused: readonly RefusedTopic[]) => void;
  onStatus?: (status: RealtimeStatus) => void;
  clock?: Clock;
  random?: () => number;
}

const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;
/** Open this long counts as working, so the backoff starts over. */
const STABLE_MS = 10_000;
/** The server said nothing for this long after we expected an answer: the connection is dead. */
const REPLY_TIMEOUT_MS = 10_000;
/** Send the next token this long before the current one expires. */
const RENEW_MARGIN_MS = 60_000;
const MIN_RENEW_MS = 5000;
const RENEW_RETRY_MS = 10_000;
/** Changes closer together than this are sent as one. The server allows 2 messages a second. */
const SUBSCRIBE_GAP_MS = 600;
/** How long after a refusal the same topics can be asked for again, so that an app cannot loop. */
const REFUSED_RETRY_MS = 10_000;

const platformSocket = (url: string): SocketLike => {
  const { WebSocket } = globalThis as unknown as { WebSocket: new (url: string) => SocketLike };
  return new WebSocket(url);
};

function parseEvent(data: unknown): EventEnvelope | undefined {
  if (typeof data !== 'string') return undefined;
  try {
    const event = JSON.parse(data) as Partial<EventEnvelope> | null;
    return typeof event?.type === 'string' && typeof event.data === 'object' && event.data !== null
      ? (event as EventEnvelope)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Messages about the connection itself; the app does not get them. */
const isProtocol = (type: string): boolean =>
  type.startsWith('connection.') || type.startsWith('subscription.');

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
  const { session, url, onEvent, onResync, onRefused, onStatus } = options;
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
  let topics: readonly string[] = [];
  /** A token the server closed the socket over, until a connection is accepted. */
  let refusedToken: string | undefined;
  /** One refresh for a refused token, until a token is accepted or a new run of failures. */
  let refreshed = false;
  let subscribes = 0;
  // The current connection; `drop` clears all of it.
  let sentToken: string | undefined;
  let authenticated = false;
  /** The `requestId` of the subscribe that is not answered yet. */
  let pending: string | undefined;
  /** The topics changed during the gap after a subscribe. */
  let outdated = false;
  let gapTimer: unknown;
  /** A topic was refused long enough ago to ask again. */
  let mayRetry = false;
  let refusedTimer: unknown;
  /** Rises with every new request for topics. */
  let changes = 0;
  let replyTimer: unknown;
  let heartbeatTimer: unknown;
  let renewTimer: unknown;

  function setStatus(next: RealtimeStatus): void {
    if (status === next) return;
    status = next;
    quietly(() => onStatus?.(next));
  }

  function heard(): void {
    clock.clearTimeout(replyTimer);
    replyTimer = undefined;
  }

  /** Does not push back a wait that is already running. */
  function awaitReply(): void {
    replyTimer ??= clock.setTimeout(() => retry(), REPLY_TIMEOUT_MS);
  }

  function forgetRefusal(): void {
    clock.clearTimeout(refusedTimer);
    mayRetry = false;
  }

  function drop(): void {
    generation += 1;
    clock.clearTimeout(retryTimer);
    clock.clearTimeout(stableTimer);
    clock.clearTimeout(heartbeatTimer);
    clock.clearTimeout(renewTimer);
    heard();
    clock.clearTimeout(gapTimer);
    gapTimer = undefined;
    outdated = false;
    forgetRefusal();
    sentToken = undefined;
    pending = undefined;
    authenticated = false;
    const old = socket;
    socket = undefined;
    if (old === undefined) return;
    old.onopen = old.onmessage = old.onclose = null;
    old.onerror = () => undefined;
    quietly(() => old.close());
  }

  function retry(closeCode?: number): void {
    if (closeCode === SOCKET_CLOSE.unauthenticated) refusedToken = sentToken ?? refusedToken;
    // Asking again soon cannot help with these.
    const slow =
      closeCode === SOCKET_CLOSE.passwordChangeRequired || closeCode === SOCKET_CLOSE.rateLimited;
    drop();
    const mine = generation;
    setStatus('offline');
    // `onStatus` may have stopped or restarted us.
    if (mine !== generation) return;
    const ceiling = slow ? MAX_DELAY_MS : Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** failures);
    failures += 1;
    // Half fixed, half random, so that many apps do not return at the same moment.
    retryTimer = clock.setTimeout(run, ceiling / 2 + (random() * ceiling) / 2);
  }

  function run(): void {
    connect().catch(() => retry());
  }

  /** The connection works: the next failure is the first of a new run. */
  function settled(): void {
    failures = 0;
    refreshed = false;
  }

  function send(message: AuthenticateRequest | SubscribeRequest | HeartbeatRequest): void {
    try {
      socket?.send(JSON.stringify(message));
    } catch {
      retry();
      return;
    }
    awaitReply();
  }

  function authenticate(accessToken: string): void {
    sentToken = accessToken;
    send({ type: 'authenticate', accessToken });
  }

  function subscribe(): void {
    // A UUID in form only: it just has to differ from this app's other requests.
    outdated = false;
    gapTimer = clock.setTimeout(() => {
      gapTimer = undefined;
      if (outdated) subscribe();
    }, SUBSCRIBE_GAP_MS);
    subscribes += 1;
    pending = `00000000-0000-4000-8000-${subscribes.toString(16).padStart(12, '0')}`;
    send({ type: 'subscribe', requestId: pending, topics: [...topics] });
  }

  function heartbeat(intervalMs: number): void {
    heartbeatTimer = clock.setTimeout(() => {
      heartbeat(intervalMs);
      send({ type: 'heartbeat' });
    }, intervalMs);
  }

  function renewIn(ms: number): void {
    clock.clearTimeout(renewTimer);
    renewTimer = clock.setTimeout(() => void renew(), ms);
  }

  async function renew(): Promise<void> {
    const mine = generation;
    const old = sentToken;
    if (old === undefined) return;
    let token: string;
    try {
      token = await session.socketTokenAfter(old);
    } catch (error) {
      if (mine !== generation) return;
      // The socket is good until the token runs out, so keep it and try again.
      if (error instanceof SignedOutError) stop();
      else renewIn(RENEW_RETRY_MS);
      return;
    }
    if (mine === generation) authenticate(token);
  }

  async function connect(): Promise<void> {
    const mine = ++generation;
    setStatus('connecting');
    if (mine !== generation) return;
    let token: string;
    let next: SocketLike;
    try {
      // Once per run of failures; more would rotate the session for a server that keeps refusing.
      if (refusedToken !== undefined && !refreshed) {
        token = await session.socketTokenAfter(refusedToken);
        refreshed = true;
      } else {
        token = await session.socketToken();
      }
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
      heard();
      authenticate(token);
    };
    next.onmessage = (message: { data: unknown }) => receive(message.data);
    next.onclose = (event: { code?: number } | undefined) => retry(event?.code);
    // A close follows every error.
    next.onerror = () => undefined;
    // Also covers a socket that never opens.
    awaitReply();
  }

  function receive(data: unknown): void {
    const event = parseEvent(data);
    if (event === undefined) return;
    heard();
    if (!isProtocol(event.type)) settled();
    if (!isKnownEvent(event)) return;
    switch (event.type) {
      case 'connection.authenticated':
        onAuthenticated(event.data.expiresInSeconds, event.data.heartbeatIntervalSeconds);
        return;
      case 'subscription.updated':
        onSubscribed(event.data.requestId, event.data.refused);
        return;
      // Nothing to do: the close code that follows an error says what happens next.
      case 'connection.heartbeat':
      case 'connection.error':
        return;
      case 'operator_session.revoked':
        session.revoked(event.data.sessionId).catch(() => undefined);
    }
    quietly(() => onEvent(event));
  }

  function onAuthenticated(expiresInSeconds: number, intervalSeconds: number): void {
    refusedToken = undefined;
    refreshed = false;
    // Counted from now on our own clock, which may disagree with the server's.
    const lifeMs = expiresInSeconds * 1000;
    renewIn(Math.max(MIN_RENEW_MS, lifeMs - RENEW_MARGIN_MS, lifeMs / 2));
    // The answer to a renewal: the subscriptions and the heartbeat carry on.
    if (authenticated) return;
    authenticated = true;
    heartbeat(intervalSeconds * 1000);
    subscribe();
  }

  function onSubscribed(requestId: string | undefined, refused: readonly RefusedTopic[]): void {
    // An answer to a set that has been replaced since.
    if (requestId !== undefined && requestId !== pending) return;
    const mine = generation;
    const asked = changes;
    if (requestId !== undefined) pending = undefined;
    if (refused.length > 0) {
      forgetRefusal();
      refusedTimer = clock.setTimeout(() => {
        mayRetry = true;
      }, REFUSED_RETRY_MS);
      quietly(() => onRefused?.(refused));
    }
    // Without a `requestId` the server ended a subscription by itself. `onRefused` may also have
    // stopped us or asked for other topics.
    if (requestId === undefined || mine !== generation || asked !== changes) return;
    if (status !== 'open') {
      setStatus('open');
      if (mine !== generation) return;
      stableTimer = clock.setTimeout(settled, STABLE_MS);
    }
    quietly(() => onResync(refused));
  }

  function start(): void {
    if (unsubscribe !== undefined) {
      if (startedEpoch === session.epoch) return;
      // Started for an earlier session, whose end we have not been told about yet.
      stop();
      if (unsubscribe !== undefined) return;
    }
    startedEpoch = session.epoch;
    settled();
    refusedToken = undefined;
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
    settled();
    run();
  }

  /**
   * The whole set of topics to get events for. It is remembered and sent on every connection, also
   * when set before `start`. Throws over `SOCKET_LIMITS.maxTopics`. Quick changes are sent as one.
   * The same set again does nothing, except that some seconds after a refusal it asks once more.
   */
  function setTopics(next: readonly string[]): void {
    const unique = [...new Set(next)];
    if (unique.length > SOCKET_LIMITS.maxTopics) throw new RangeError('Too many topics');
    const same = unique.length === topics.length && unique.every((t) => topics.includes(t));
    if (same && !mayRetry) return;
    forgetRefusal();
    topics = unique;
    if (!authenticated) return;
    changes += 1;
    // An answer to the earlier set no longer counts.
    pending = undefined;
    if (gapTimer === undefined) subscribe();
    else outdated = true;
  }

  return {
    start,
    stop,
    reconnectNow,
    setTopics,
    get status(): RealtimeStatus {
      return status;
    },
  };
}
