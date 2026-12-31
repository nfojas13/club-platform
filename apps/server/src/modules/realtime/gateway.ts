import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { MANAGER_SOCKET_PATH, SOCKET_CLOSE, SOCKET_LIMITS } from '@club/contracts';
import type { Logger } from 'pino';
import { WebSocketServer, type RawData, type ServerOptions, type WebSocket } from 'ws';
import type { PermissionSnapshot } from '../../auth/permissions/index.js';
import type { AuthenticatedPrincipal } from '../../auth/permissions/principal.js';
import { MAP_CHANNEL, type ListenerHandlers } from '../../db/realtime.js';
import type { AccessTokenClaims } from '../auth/index.js';
import {
  branchOfTopic,
  branchTopic,
  branchUpdatedMessage,
  clientMessage,
  isMapTopic,
  mapTopic,
  serverEvent,
  type ClientMessage,
} from './messages.js';
import type { MapSignals } from './map-channel.js';
import { AddressBuckets, TokenBucket } from './token-bucket.js';

export interface GatewayTimings {
  /** How often the access of each connected session is read again. */
  readonly sweepMs: number;
  /**
   * A socket whose last good access read began longer ago than this is closed, and so is every
   * socket when the database last answered longer ago than this.
   */
  readonly staleMs: number;
  /** Longest one read is waited for; then the sockets of that session are closed. */
  readonly loadMs: number;
}

export type SocketLimits = Readonly<Record<keyof typeof SOCKET_LIMITS, number>>;

export const GATEWAY_TIMINGS: GatewayTimings = {
  sweepMs: 2_000,
  staleMs: 4_000,
  loadMs: 2_500,
};

const READ_CONCURRENCY = 5;
/**
 * A read that is slow gives up its place among the `READ_CONCURRENCY`, so that hung reads do not
 * hold the others back; this bounds how many are then waited for at once. It does not bound the
 * queries: a read given up after `loadMs` is not cancelled, keeps its pool connection and is no
 * longer counted. The connections are bounded where the reads are wired (`realtime.module.ts`).
 */
const MAX_READS_OUTSTANDING = 25;
export const REASON_TIMEOUT_MS = 500;
/** How long a peer has to answer a close before the connection is destroyed. */
const CLOSE_TIMEOUT_MS = 1_000;

// `closeTimeout` is an option of `ws` that `@types/ws` 8.18 does not declare yet.
const serverOptions = (maxPayload: number): ServerOptions & { readonly closeTimeout: number } => ({
  noServer: true,
  clientTracking: false,
  maxPayload,
  closeTimeout: CLOSE_TIMEOUT_MS,
});

export interface GatewayDeps {
  /** Exact origins (`https://host[:port]`) a browser may connect from. */
  readonly allowedOrigins: readonly string[];
  readonly verifyToken: (token: string, now: Date) => AccessTokenClaims | undefined;
  readonly clock: () => Date;
  readonly loadFor: (principal: AuthenticatedPrincipal) => Promise<PermissionSnapshot | undefined>;
  readonly existingBranches: (ids: readonly string[]) => Promise<ReadonlySet<string>>;
  readonly revocationReason: (sessionId: string, operatorId: string) => Promise<string | undefined>;
  readonly ping: () => Promise<boolean>;
  readonly createListener: (handlers: ListenerHandlers) => {
    start(): Promise<void>;
    stop(): Promise<void>;
  };
  /** The client address of an upgrade, as HTTP would see it, in the form of the login throttle. */
  readonly clientAddress: (request: IncomingMessage) => string;
  readonly logger: Logger;
  /** The live map (P2-14). Left out: its signals are ignored. */
  readonly map?: MapSignals;
  readonly timings?: GatewayTimings;
  /** Replaces single limits of the contract; for tests. */
  readonly limits?: Partial<SocketLimits>;
}

interface Identity {
  readonly operatorId: string;
  readonly sessionId: string;
  readonly authVersion: number;
  readonly expiresAtMs: number;
}

interface Connection {
  readonly socket: WebSocket;
  readonly address: string;
  readonly bucket: TokenBucket;
  identity?: Identity;
  topics: Set<string>;
  /** When the last good access read of this socket began (`performance.now`). */
  verifiedAt: number;
  freshTimer?: NodeJS.Timeout;
  /** The messages of one socket are handled one after the other. */
  queue: Promise<void>;
  closing: boolean;
  authTimer: NodeJS.Timeout;
  idleTimer: NodeJS.Timeout;
  expiryTimer?: NodeJS.Timeout;
}

type ErrorCode =
  | 'bad_message'
  | 'unauthenticated'
  | 'password_change_required'
  | 'timeout'
  | 'rate_limited'
  | 'unavailable';

const CLOSE: Readonly<Record<ErrorCode, number>> = {
  bad_message: SOCKET_CLOSE.badMessage,
  unauthenticated: SOCKET_CLOSE.unauthenticated,
  password_change_required: SOCKET_CLOSE.passwordChangeRequired,
  timeout: SOCKET_CLOSE.timeout,
  rate_limited: SOCKET_CLOSE.rateLimited,
  unavailable: SOCKET_CLOSE.tryAgainLater,
};

const passwordBlocked = (snapshot: PermissionSnapshot): boolean =>
  snapshot.password.changeRequired || snapshot.password.expired;

const maySee = (snapshot: PermissionSnapshot, topic: string): boolean => {
  const branchId = branchOfTopic(topic);
  // The same permission as the REST equivalent: GET .../live-map and GET /branches/{branchId}.
  return (
    branchId !== undefined &&
    snapshot.has(isMapTopic(topic) ? 'hosts.view' : 'branches.view', branchId)
  );
};

const refusal = (topic: string) => ({ topic, code: 'topic_unavailable' });

/**
 * The manager socket (ADR 0019). The global permission guard does not reach it, so every check is
 * made here, against the database, and whatever cannot be decided closes the socket. Frames carry
 * tokens and are never logged.
 */
export class ManagerGateway {
  readonly #connections = new Set<Connection>();
  readonly #server: WebSocketServer;
  readonly #timings: GatewayTimings;
  readonly #limits: SocketLimits;
  /** The upgrade requests of each client address. */
  readonly #upgrades: AddressBuckets;
  readonly #listener: ReturnType<GatewayDeps['createListener']>;
  #listening = false;
  #stale = false;
  #stopping = false;
  #readTimer: NodeJS.Timeout | undefined;
  #pingTimer: NodeJS.Timeout | undefined;
  /** When each session and token version was last read, and whether a read is under way. */
  readonly #reads = new Map<string, { startedAt: number; reading: boolean }>();
  #slotsTaken = 0;
  #outstanding = 0;
  #checkedAt = -Infinity;
  #staleTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: GatewayDeps) {
    this.#timings = deps.timings ?? GATEWAY_TIMINGS;
    this.#limits = { ...SOCKET_LIMITS, ...deps.limits };
    this.#server = new WebSocketServer(serverOptions(this.#limits.maxMessageBytes));
    this.#upgrades = new AddressBuckets(
      this.#limits.upgradeBurstPerAddress,
      this.#limits.upgradesPerSecondPerAddress,
    );
    this.#listener = deps.createListener({
      up: () => {
        this.#listening = true;
      },
      down: () => {
        this.#listening = false;
        this.#closeAll('unavailable');
        deps.map?.lost();
      },
      notification: (payload, channel) => {
        if (channel === MAP_CHANNEL) deps.map?.notification(payload);
        else this.#deliver(payload);
      },
    });
  }

  async start(): Promise<void> {
    this.#checked(performance.now());
    const { sweepMs } = this.#timings;
    this.#readTimer = setInterval(() => this.#readDue(), sweepMs / 8);
    this.#pingTimer = setInterval(() => void this.#ping(), sweepMs / 2);
    await this.#listener.start();
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    clearInterval(this.#readTimer);
    clearInterval(this.#pingTimer);
    clearTimeout(this.#staleTimer);
    const open = [...this.#connections];
    const closed = open.map(
      (c) => new Promise<void>((resolve) => c.socket.once('close', () => resolve())),
    );
    for (const connection of open) this.#close(connection, SOCKET_CLOSE.goingAway);
    // closeTimeout destroys the ones that do not answer.
    await Promise.all(closed);
    await this.#listener.stop();
  }

  /** The `upgrade` event of the API's HTTP server. */
  readonly upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on('error', () => socket.destroy());
    if (this.#stopping) return void socket.destroy();
    const address = this.deps.clientAddress(request);
    // Every upgrade request for the socket counts, also one that is refused below.
    if (request.url?.split('?')[0] === MANAGER_SOCKET_PATH && !this.#upgrades.take(address)) {
      return refuseUpgrade(socket, '429 Too Many Requests');
    }
    // Exactly the path: no query string, so that no token is ever put into a URL.
    if (request.url !== MANAGER_SOCKET_PATH) return refuseUpgrade(socket, '404 Not Found');
    const origin = request.headers.origin;
    if (origin !== undefined && !this.deps.allowedOrigins.includes(origin)) {
      return refuseUpgrade(socket, '403 Forbidden');
    }
    this.#server.handleUpgrade(request, socket, head, (ws) => this.#accept(ws, address));
  };

  get #available(): boolean {
    return this.#listening && !this.#stale && !this.#stopping;
  }

  #accept(socket: WebSocket, address: string): void {
    // A protocol error (too large, bad frame): `ws` closes the socket itself.
    socket.on('error', (err) => {
      this.deps.logger.debug(
        { event: 'realtime_socket_error', code: (err as { code?: unknown }).code },
        'manager socket error',
      );
    });
    const unauthenticated = [...this.#connections].filter((c) => c.identity === undefined);
    if (
      !this.#available ||
      this.#connections.size >= this.#limits.maxSockets ||
      unauthenticated.length >= this.#limits.maxUnauthenticatedSockets ||
      unauthenticated.filter((c) => c.address === address).length >=
        this.#limits.maxUnauthenticatedSocketsPerAddress
    ) {
      socket.send(serverEvent('connection.error', { code: 'unavailable' }));
      socket.close(SOCKET_CLOSE.tryAgainLater);
      return;
    }
    const connection: Connection = {
      socket,
      address,
      bucket: new TokenBucket(this.#limits.messageBurst, this.#limits.messagesPerSecond),
      topics: new Set(),
      verifiedAt: -Infinity,
      queue: Promise.resolve(),
      closing: false,
      authTimer: setTimeout(() => this.#fail(connection, 'timeout'), this.#limits.authTimeoutMs),
      idleTimer: setTimeout(() => this.#fail(connection, 'timeout'), this.#limits.idleTimeoutMs),
    };
    this.#connections.add(connection);
    socket.on('close', () => {
      this.#retire(connection);
      this.#connections.delete(connection);
    });
    // Control frames count against the rate too; they do not keep an idle socket open. The server
    // sends no ping, so every pong is unasked for.
    const control = () => {
      if (!connection.bucket.take()) this.#fail(connection, 'rate_limited');
    };
    socket.on('ping', control);
    socket.on('pong', control);
    socket.on('message', (data, isBinary) => {
      if (connection.closing) return;
      if (!connection.bucket.take()) return this.#fail(connection, 'rate_limited');
      connection.idleTimer.refresh();
      connection.queue = connection.queue
        .then(() => this.#handle(connection, data, isBinary))
        .catch((err: unknown) => {
          this.deps.logger.error({ err }, 'manager socket message failed');
          this.#fail(connection, 'unavailable');
        });
    });
  }

  async #handle(connection: Connection, data: RawData, isBinary: boolean): Promise<void> {
    if (connection.closing) return;
    const message = isBinary ? undefined : parseMessage(data);
    if (message === undefined) return this.#fail(connection, 'bad_message');
    if (message.type === 'authenticate') {
      return this.#authenticate(connection, message.accessToken);
    }
    const identity = connection.identity;
    if (identity === undefined || identity.expiresAtMs <= this.deps.clock().getTime()) {
      return this.#fail(connection, 'unauthenticated');
    }
    if (message.type === 'heartbeat') {
      this.#send(
        connection,
        serverEvent('connection.heartbeat', { expiresInSeconds: this.#expiresIn(identity) }),
      );
      return;
    }
    return this.#subscribe(connection, identity, message);
  }

  async #authenticate(connection: Connection, token: string): Promise<void> {
    if (!this.#available) return this.#fail(connection, 'unavailable');
    const claims = this.deps.verifyToken(token, this.deps.clock());
    const before = connection.identity;
    // A later token must be of the same operator and session.
    if (
      claims === undefined ||
      (before !== undefined &&
        (claims.sub !== before.operatorId || claims.sid !== before.sessionId))
    ) {
      return this.#fail(connection, 'unauthenticated');
    }
    if (claims.scp !== undefined) return this.#fail(connection, 'password_change_required');
    const identity: Identity = {
      operatorId: claims.sub,
      sessionId: claims.sid,
      authVersion: claims.av,
      expiresAtMs: claims.exp * 1000,
    };
    const startedAt = performance.now();
    const snapshot = await this.deps.loadFor(identity);
    if (connection.closing) return;
    // A read this slow may be older than a revocation that the next sweep would find too late.
    if (!this.#available || performance.now() - startedAt > this.#timings.sweepMs) {
      return this.#fail(connection, 'unavailable');
    }
    if (snapshot === undefined) {
      if (before === undefined) return this.#fail(connection, 'unauthenticated');
      return this.#loseAccess(connection, identity);
    }
    if (passwordBlocked(snapshot)) return this.#fail(connection, 'password_change_required');
    if (
      before === undefined &&
      (this.#socketsWhere((i) => i.sessionId === identity.sessionId) >=
        this.#limits.maxSocketsPerSession ||
        this.#socketsWhere((i) => i.operatorId === identity.operatorId) >=
          this.#limits.maxSocketsPerOperator)
    ) {
      return this.#fail(connection, 'unavailable');
    }
    connection.identity = identity;
    this.#verified(connection, startedAt);
    clearTimeout(connection.authTimer);
    clearTimeout(connection.expiryTimer);
    // The socket is trusted until the token expires, and no longer.
    connection.expiryTimer = setTimeout(
      () => this.#fail(connection, 'unauthenticated'),
      Math.max(0, identity.expiresAtMs - this.deps.clock().getTime()),
    );
    this.#send(
      connection,
      serverEvent('connection.authenticated', {
        sessionId: identity.sessionId,
        expiresInSeconds: this.#expiresIn(identity),
        heartbeatIntervalSeconds: this.#limits.heartbeatIntervalSeconds,
      }),
    );
  }

  async #subscribe(
    connection: Connection,
    identity: Identity,
    message: Extract<ClientMessage, { type: 'subscribe' }>,
  ): Promise<void> {
    const requested = [...new Set(message.topics)];
    // One retry, when a newer read of this socket overtakes the one made here.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const startedAt = performance.now();
      const snapshot = await this.deps.loadFor(identity);
      if (connection.closing) return;
      if (snapshot === undefined) return this.#loseAccess(connection, identity);
      if (passwordBlocked(snapshot)) return this.#fail(connection, 'password_change_required');
      // Existence is looked up for every well formed topic, allowed or not.
      const existing = await this.deps.existingBranches(
        requested.map(branchOfTopic).filter((id) => id !== undefined),
      );
      if (connection.closing || !this.#available) return;
      // As for authenticate: what was read this slowly may be older than a revocation.
      if (performance.now() - startedAt > this.#timings.sweepMs) break;
      // A check that began after this read has finished: it may have seen a permission removed that
      // this snapshot still holds.
      if (connection.verifiedAt > startedAt) continue;
      // An owner holds the key for any id, so the branch must also exist.
      const accepted = requested.filter(
        (topic) => maySee(snapshot, topic) && existing.has(branchOfTopic(topic) as string),
      );
      connection.topics = new Set(accepted);
      this.#send(
        connection,
        serverEvent('subscription.updated', {
          requestId: message.requestId,
          topics: accepted,
          refused: requested.filter((topic) => !connection.topics.has(topic)).map(refusal),
        }),
      );
      return;
    }
    this.#fail(connection, 'unavailable');
  }

  /** The database answers: the gateway as a whole may go on. */
  async #ping(): Promise<void> {
    this.#upgrades.prune();
    const startedAt = performance.now();
    const answered = await within(this.deps.ping(), this.#timings.loadMs).catch(() => false);
    if (answered) this.#checked(startedAt);
  }

  /**
   * Starts the access reads that are due, one per session and token version, the longest waiting
   * first. Each runs on its own: a slow or hung one delays nobody else's result.
   */
  #readDue(): void {
    if (this.#stopping) return;
    const groups = new Map<string, { identity: Identity; members: Connection[] }>();
    for (const connection of this.#connections) {
      const identity = connection.identity;
      if (identity === undefined || connection.closing) continue;
      const key = `${identity.sessionId}:${identity.authVersion}`;
      const group = groups.get(key) ?? { identity, members: [] };
      group.members.push(connection);
      groups.set(key, group);
    }
    for (const [key, read] of this.#reads) {
      if (!read.reading && !groups.has(key)) this.#reads.delete(key);
    }
    const now = performance.now();
    const due = [...groups]
      .map(([key, group]) => {
        let read = this.#reads.get(key);
        if (read === undefined) {
          const startedAt = Math.min(...group.members.map((c) => c.verifiedAt));
          read = { startedAt, reading: false };
          this.#reads.set(key, read);
        }
        return { ...group, read };
      })
      .filter(({ read }) => !read.reading && now - read.startedAt >= this.#timings.sweepMs)
      .sort((a, b) => a.read.startedAt - b.read.startedAt);
    for (const { identity, members, read } of due) {
      if (this.#slotsTaken >= READ_CONCURRENCY || this.#outstanding >= MAX_READS_OUTSTANDING)
        return;
      void this.#read(identity, members, read);
    }
  }

  /** Reads the access of one session again. A read that fails or hangs closes its sockets only. */
  async #read(
    identity: Identity,
    members: readonly Connection[],
    read: { startedAt: number; reading: boolean },
  ): Promise<void> {
    const startedAt = performance.now();
    read.startedAt = startedAt;
    read.reading = true;
    this.#outstanding += 1;
    this.#slotsTaken += 1;
    let holdsSlot = true;
    const release = () => {
      if (!holdsSlot) return;
      holdsSlot = false;
      this.#slotsTaken -= 1;
      this.#readDue();
    };
    const slow = setTimeout(release, this.#timings.sweepMs / 4);
    try {
      const snapshot = await within(this.deps.loadFor(identity), this.#timings.loadMs);
      this.#checked(startedAt);
      await Promise.all(members.map((c) => this.#recheck(c, identity, snapshot, startedAt)));
    } catch (err) {
      this.deps.logger.warn({ err }, 'manager socket access check failed');
      for (const c of members) {
        if (c.identity?.authVersion === identity.authVersion) this.#fail(c, 'unavailable');
      }
    } finally {
      clearTimeout(slow);
      read.reading = false;
      this.#outstanding -= 1;
      release();
    }
  }

  /** A good read of this socket's access began at `startedAt`: it is trusted for `staleMs`. */
  #verified(connection: Connection, startedAt: number): void {
    if (startedAt <= connection.verifiedAt) return;
    connection.verifiedAt = startedAt;
    clearTimeout(connection.freshTimer);
    // A timer of its own, so that it fires even while the next read hangs.
    connection.freshTimer = setTimeout(
      () => this.#fail(connection, 'unavailable'),
      Math.max(0, this.#timings.staleMs - (performance.now() - startedAt)),
    );
  }

  async #recheck(
    connection: Connection,
    checked: Identity,
    snapshot: PermissionSnapshot | undefined,
    startedAt: number,
  ): Promise<void> {
    // Skipped when the socket has authenticated with another token version in the meantime.
    if (connection.closing || connection.identity?.authVersion !== checked.authVersion) return;
    if (snapshot === undefined) return this.#loseAccess(connection, checked);
    if (passwordBlocked(snapshot)) return this.#fail(connection, 'password_change_required');
    this.#verified(connection, startedAt);
    const lost = [...connection.topics].filter((topic) => !maySee(snapshot, topic));
    if (lost.length === 0) return;
    for (const topic of lost) connection.topics.delete(topic);
    this.#send(
      connection,
      serverEvent('subscription.updated', {
        topics: [...connection.topics],
        refused: lost.map(refusal),
      }),
    );
  }

  async #loseAccess(connection: Connection, identity: Identity): Promise<void> {
    if (connection.closing) return;
    // From here nothing is delivered or accepted, also while the reason is read.
    this.#retire(connection);
    const reason = await this.#reasonOf(identity);
    if (reason !== undefined) {
      connection.socket.send(
        serverEvent('operator_session.revoked', { sessionId: identity.sessionId, reason }),
      );
    }
    connection.socket.send(serverEvent('connection.error', { code: 'unauthenticated' }));
    connection.socket.close(CLOSE.unauthenticated);
  }

  /** Never fails and never waits long: without the reason the socket is closed all the same. */
  #reasonOf(identity: Identity): Promise<string | undefined> {
    const read = this.deps.revocationReason(identity.sessionId, identity.operatorId);
    return within(read, REASON_TIMEOUT_MS).catch(() => undefined);
  }

  #deliver(payload: string): void {
    let parsed;
    try {
      parsed = branchUpdatedMessage.safeParse(JSON.parse(payload));
    } catch {
      parsed = undefined;
    }
    if (parsed?.success !== true) {
      this.deps.logger.warn({ event: 'realtime_bad_notification' }, 'notification ignored');
      return;
    }
    this.#publish(branchTopic(parsed.data.branchId), JSON.stringify(parsed.data));
  }

  mapSubscribed(branchId: string): boolean {
    const topic = mapTopic(branchId);
    return [...this.#connections].some((c) => c.topics.has(topic));
  }

  publishMap(branchId: string, message: string): void {
    this.#publish(mapTopic(branchId), message);
  }

  closeMap(branchId?: string): void {
    const wanted =
      branchId === undefined ? isMapTopic : (topic: string) => topic === mapTopic(branchId);
    for (const connection of this.#connections) {
      if ([...connection.topics].some(wanted)) this.#fail(connection, 'unavailable');
    }
  }

  #publish(topic: string, message: string): void {
    if (!this.#available) return;
    const now = this.deps.clock().getTime();
    for (const connection of this.#connections) {
      if (connection.topics.has(topic) && (connection.identity?.expiresAtMs ?? 0) > now) {
        this.#send(connection, message);
      }
    }
  }

  /** The database answered a question asked at `startedAt`. Good for `staleMs` from then. */
  #checked(startedAt: number): void {
    if (this.#stopping || startedAt <= this.#checkedAt) return;
    this.#checkedAt = startedAt;
    clearTimeout(this.#staleTimer);
    const left = this.#timings.staleMs - (performance.now() - startedAt);
    if (left <= 0) return this.#goStale();
    this.#stale = false;
    // A timer of its own, so that it fires even while a query hangs.
    this.#staleTimer = setTimeout(() => this.#goStale(), left);
  }

  #goStale(): void {
    if (!this.#stale) {
      this.deps.logger.warn({ event: 'realtime_check_stale' }, 'the database stopped answering');
    }
    this.#stale = true;
    this.#closeAll('unavailable');
  }

  #socketsWhere(matches: (identity: Identity) => boolean): number {
    let count = 0;
    for (const c of this.#connections) {
      if (!c.closing && c.identity !== undefined && matches(c.identity)) count += 1;
    }
    return count;
  }

  #expiresIn(identity: Identity): number {
    return Math.max(0, Math.floor((identity.expiresAtMs - this.deps.clock().getTime()) / 1000));
  }

  #send(connection: Connection, message: string): void {
    if (connection.closing) return;
    // A reader that does not keep up is dropped rather than buffered for.
    if (connection.socket.bufferedAmount > this.#limits.maxBufferedBytes) {
      this.#close(connection, SOCKET_CLOSE.tryAgainLater);
      return;
    }
    connection.socket.send(message);
  }

  #fail(connection: Connection, code: ErrorCode): void {
    this.#send(connection, serverEvent('connection.error', { code }));
    this.#close(connection, CLOSE[code]);
  }

  #closeAll(code: ErrorCode): void {
    for (const connection of this.#connections) this.#fail(connection, code);
  }

  #close(connection: Connection, code: number): void {
    if (connection.closing) return;
    this.#retire(connection);
    connection.socket.close(code);
  }

  /** Ends the timers and subscriptions of a socket that is closing or closed. */
  #retire(connection: Connection): void {
    connection.closing = true;
    connection.topics.clear();
    clearTimeout(connection.authTimer);
    clearTimeout(connection.idleTimer);
    clearTimeout(connection.expiryTimer);
    clearTimeout(connection.freshTimer);
  }
}

/** The result of `promise`, or a failure when it takes longer than `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('the read took too long')), ms);
    });
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

function parseMessage(data: RawData): ClientMessage | undefined {
  try {
    // With the default binary type a message is one Buffer.
    const parsed = clientMessage.safeParse(JSON.parse((data as Buffer).toString('utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function refuseUpgrade(socket: Duplex, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () =>
    socket.destroy(),
  );
}
