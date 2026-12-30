import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { HOST_SOCKET_CLOSE, HOST_SOCKET_LIMITS, HOST_SOCKET_PATH } from '@club/contracts';
import { compareClientVersions } from '@club/domain';
import type { Logger } from 'pino';
import { WebSocketServer, type RawData, type ServerOptions, type WebSocket } from 'ws';
import type { HostCheckRow, HostReport } from '../../db/host-repository.js';
import type { Database, Transaction } from '../../db/index.js';
import type { DeviceTokenClaims } from '../auth/index.js';
import { refuseUpgrade, serverEvent, AddressBuckets, TokenBucket } from '../realtime/index.js';
import { PcLog } from './host-log.js';
import { hostMessage, type HostMessage } from './host-messages.js';
import type { PcShare } from './pc-share.js';

export interface HostTimings {
  /** The pause between one check of all connected PCs (one query) and the next. */
  readonly sweepMs: number;
  /** A socket whose last good check began longer ago than this is closed. */
  readonly staleMs: number;
  /**
   * A check that takes this long still keeps healthy sockets: `sweepMs + 2 * loadMs` stays under
   * `staleMs`. A slower one is logged, and if it goes on the sockets are closed.
   */
  readonly loadMs: number;
  /** How often what the PCs reported is written. */
  readonly reportMs: number;
}

/**
 * A revoked PC is gone within 5 s. Its socket was last found good by a check that began before the
 * revocation, so `staleMs` closes it at the latest, also when no later check answers.
 */
export const HOST_TIMINGS: HostTimings = {
  sweepMs: 500,
  staleMs: 4_800,
  loadMs: 2_000,
  reportMs: 1_000,
};

export type HostLimits = Readonly<Record<keyof typeof HOST_SOCKET_LIMITS, number>>;

const CLOSE_TIMEOUT_MS = 1_000;
/** Unsent data above this closes a PC that does not read, instead of being buffered for. */
const HOST_MAX_BUFFERED_BYTES = 65_536;

export interface HostGatewayDeps {
  readonly verifyToken: (
    token: string,
    now: Date,
  ) => { claims: DeviceTokenClaims; expiresAtMs: number } | undefined;
  readonly clock: () => Date;
  /** False when this PC has asked too often; asked before the database is read. */
  readonly mayRead: (deviceId: string) => boolean;
  /** One query for all of them. A PC that is not there has no row. */
  readonly check: (
    pairs: readonly { deviceId: string; setupKeyId: string }[],
  ) => Promise<readonly HostCheckRow[]>;
  /** The check of one authenticating socket, and when its query began (`performance.now`). */
  readonly checkOne: (pair: {
    deviceId: string;
    setupKeyId: string;
  }) => Promise<{ row: HostCheckRow | undefined; startedAt: number }>;
  readonly report: (reports: readonly HostReport[]) => Promise<void>;
  /** The forms of a client address: the one limits count by, and the one stored. */
  readonly address: (ip: string | undefined) => { key: string; ip: string | null };
  readonly upgradeBurst: number;
  readonly upgradesPerSecond: number;
  readonly minClientVersion: string;
  readonly logger: Logger;
  readonly timings?: HostTimings;
  /** Replaces single limits of the contract; for tests. */
  readonly limits?: Partial<HostLimits>;
}

interface Identity {
  readonly deviceId: string;
  readonly branchId: string;
  readonly setupKeyId: string;
  readonly expiresAtMs: number;
}

interface Connection {
  readonly socket: WebSocket;
  readonly address: string;
  readonly ip: string | null;
  readonly bucket: TokenBucket;
  identity?: Identity;
  verifiedAt: number;
  freshTimer?: NodeJS.Timeout;
  queue: Promise<void>;
  closing: boolean;
  authTimer: NodeJS.Timeout;
  idleTimer: NodeJS.Timeout;
  expiryTimer?: NodeJS.Timeout;
}

interface Refusal {
  readonly code: string;
  readonly close: number;
}

const refusal = (code: string, close: number): Refusal => ({ code, close });
const UNAUTHENTICATED = refusal('unauthenticated', HOST_SOCKET_CLOSE.unauthenticated);
const UNAVAILABLE = refusal('unavailable', HOST_SOCKET_CLOSE.tryAgainLater);
const BAD_MESSAGE = refusal('bad_message', HOST_SOCKET_CLOSE.badMessage);
const RATE_LIMITED = refusal('rate_limited', HOST_SOCKET_CLOSE.rateLimited);
const TIMEOUT = refusal('timeout', HOST_SOCKET_CLOSE.timeout);
const TOO_OLD = refusal('client_too_old', HOST_SOCKET_CLOSE.clientTooOld);

/** Why the PC of a token may not stay, if so. As `DeviceAuthService.deviceOf` decides it. */
function refusalOf(row: HostCheckRow | undefined, identity: Identity): Refusal | undefined {
  const unknown = refusal('device_unknown', HOST_SOCKET_CLOSE.unauthenticated);
  if (row === undefined) return unknown;
  // The PC asks for a new token and learns the same from HTTP.
  if (!row.keyLive) return refusal('setup_key_invalid', HOST_SOCKET_CLOSE.unauthenticated);
  if (row.branchId !== identity.branchId) return unknown;
  if (row.status !== 'active') {
    return refusal(`device_${row.status}`, HOST_SOCKET_CLOSE.deviceRefused);
  }
  return row.seated ? undefined : unknown;
}

const pairKey = (pair: { deviceId: string; setupKeyId: string }): string =>
  `${pair.deviceId}:${pair.setupKeyId}`;

/**
 * A read in the PCs' share, with the time it began. The time is taken inside the transaction: the
 * wait for a place in the share is there, says nothing about the rows, and must not count against
 * the socket's trust.
 */
export function timedInShare<T>(
  share: Pick<PcShare, 'run'>,
  database: Pick<Database, 'withTransaction'>,
  query: (tx: Transaction) => Promise<T>,
): Promise<{ result: T; startedAt: number }> {
  return share.run(() =>
    database.withTransaction({ isolation: 'read committed', readOnly: true }, async (tx) => {
      const startedAt = performance.now();
      return { result: await query(tx), startedAt };
    }),
  );
}

/**
 * The host socket (ADR 0024, 0027). The permission guard does not reach it: the device token and
 * the PC's rows are checked here, and whatever cannot be decided closes the socket. A PC can only
 * report facts about itself. Frames carry tokens and are never logged.
 */
export class HostGateway {
  readonly #connections = new Set<Connection>();
  readonly #server: WebSocketServer;
  readonly #timings: HostTimings;
  readonly #limits: HostLimits;
  readonly #upgrades: AddressBuckets;
  readonly #log: PcLog;
  /** The latest report of each PC that is not written yet. */
  #reports = new Map<string, HostReport>();
  #writing: Promise<void> | undefined;
  #sweepTimer: NodeJS.Timeout | undefined;
  #stopping = false;
  #timers: NodeJS.Timeout[] = [];

  constructor(private readonly deps: HostGatewayDeps) {
    this.#timings = deps.timings ?? HOST_TIMINGS;
    this.#limits = { ...HOST_SOCKET_LIMITS, ...deps.limits };
    // Two options of `ws` that `@types/ws` 8.18 does not declare yet.
    this.#server = new WebSocketServer({
      noServer: true,
      clientTracking: false,
      maxPayload: this.#limits.maxMessageBytes,
      closeTimeout: CLOSE_TIMEOUT_MS,
      // `ws` answers pings itself, past `#send`: with this many answers unsent it ends the socket.
      maxPendingAutoPongs: 60,
    } as ServerOptions);
    this.#upgrades = new AddressBuckets(deps.upgradeBurst, deps.upgradesPerSecond);
    this.#log = new PcLog(deps.logger);
  }

  start(): void {
    this.#timers = [
      setInterval(() => void this.#write(), this.#timings.reportMs),
      setInterval(() => this.#upgrades.prune(), 10_000),
    ];
    this.#scheduleSweep();
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    this.#timers.forEach((timer) => clearInterval(timer));
    clearTimeout(this.#sweepTimer);
    const open = [...this.#connections];
    const closed = open.map(
      (c) => new Promise<void>((resolve) => c.socket.once('close', () => resolve())),
    );
    for (const connection of open) this.#close(connection, HOST_SOCKET_CLOSE.goingAway);
    await Promise.all(closed);
    await this.#writing;
    await this.#write();
  }

  /** An upgrade request whose path is `HOST_SOCKET_PATH`, with or without a query string. */
  upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    clientIp: string | undefined,
  ): void {
    socket.on('error', () => socket.destroy());
    if (this.#stopping) return void socket.destroy();
    const address = this.deps.address(clientIp);
    if (!this.#upgrades.take(address.key)) return refuseUpgrade(socket, '429 Too Many Requests');
    // Exactly the path, so that no token is ever put into a URL.
    if (request.url !== HOST_SOCKET_PATH) return refuseUpgrade(socket, '404 Not Found');
    // A PC sends no Origin; a web page always does, and has no business here.
    if (request.headers.origin !== undefined) return refuseUpgrade(socket, '403 Forbidden');
    this.#server.handleUpgrade(request, socket, head, (ws) => this.#accept(ws, address));
  }

  /** Closes the sockets of a revoked setup key at once; the sweep is what covers a race. */
  closeSetupKey(setupKeyId: string): void {
    for (const connection of this.#connections) {
      if (connection.identity?.setupKeyId === setupKeyId) {
        this.#refuse(connection, refusal('setup_key_invalid', HOST_SOCKET_CLOSE.unauthenticated));
      }
    }
  }

  #accept(socket: WebSocket, { key, ip }: { key: string; ip: string | null }): void {
    socket.on('error', (err) => {
      this.deps.logger.debug(
        { event: 'host_socket_error', code: (err as { code?: unknown }).code },
        'host socket error',
      );
    });
    let fromAddress = 0;
    let unauthenticated = 0;
    let unauthenticatedFromAddress = 0;
    for (const c of this.#connections) {
      if (c.address === key) fromAddress += 1;
      if (c.identity !== undefined) continue;
      unauthenticated += 1;
      if (c.address === key) unauthenticatedFromAddress += 1;
    }
    if (
      this.#stopping ||
      this.#connections.size >= this.#limits.maxSockets ||
      fromAddress >= this.#limits.maxSocketsPerAddress ||
      unauthenticated >= this.#limits.maxUnauthenticatedSockets ||
      unauthenticatedFromAddress >= this.#limits.maxUnauthenticatedSocketsPerAddress
    ) {
      socket.send(serverEvent('connection.error', { code: UNAVAILABLE.code }));
      socket.close(UNAVAILABLE.close);
      return;
    }
    const connection: Connection = {
      socket,
      address: key,
      ip,
      bucket: new TokenBucket(this.#limits.messageBurst, this.#limits.messagesPerSecond),
      verifiedAt: -Infinity,
      queue: Promise.resolve(),
      closing: false,
      authTimer: setTimeout(() => this.#refuse(connection, TIMEOUT), this.#limits.authTimeoutMs),
      idleTimer: setTimeout(() => this.#refuse(connection, TIMEOUT), this.#limits.idleTimeoutMs),
    };
    this.#connections.add(connection);
    socket.on('close', () => {
      this.#retire(connection);
      this.#connections.delete(connection);
    });
    // Control frames count against the rate too; they do not keep a silent socket open.
    // Answers to pings do not pass `#send`, so a PC that does not read is looked for here too.
    const control = () => {
      if (this.#dropSlow(connection)) return;
      if (!connection.bucket.take()) this.#refuse(connection, RATE_LIMITED);
    };
    socket.on('ping', control);
    socket.on('pong', control);
    socket.on('message', (data, isBinary) => {
      if (connection.closing) return;
      if (!connection.bucket.take()) return this.#refuse(connection, RATE_LIMITED);
      connection.idleTimer.refresh();
      connection.queue = connection.queue
        .then(() => this.#handle(connection, data, isBinary))
        .catch((err: unknown) => {
          this.deps.logger.warn({ err }, 'host socket message failed');
          this.#refuse(connection, UNAVAILABLE);
        });
    });
  }

  async #handle(connection: Connection, data: RawData, isBinary: boolean): Promise<void> {
    if (connection.closing) return;
    const message = isBinary ? undefined : parseMessage(data);
    if (message === undefined) return this.#refuse(connection, BAD_MESSAGE);
    if (message.type === 'authenticate') return this.#authenticate(connection, message);
    const identity = connection.identity;
    if (identity === undefined || identity.expiresAtMs <= this.deps.clock().getTime()) {
      return this.#refuse(connection, UNAUTHENTICATED);
    }
    switch (message.type) {
      case 'heartbeat':
        if (this.#tooOld(message.clientVersion)) return this.#refuse(connection, TOO_OLD);
        this.#reported(connection, identity, message.clientVersion, message.computerName);
        this.#send(
          connection,
          serverEvent('connection.heartbeat', { expiresInSeconds: this.#expiresIn(identity) }),
        );
        return;
      case 'log':
        this.#log.write(identity, message.entries);
        return;
      // Commands are P2-13 and the reports that end a session P2-12: accepted, nothing changes.
      case 'command_result':
      case 'recovery_used':
        // Debug: a PC could otherwise fill the log with these.
        this.deps.logger.debug(
          { event: 'host_message_ignored', type: message.type, deviceId: identity.deviceId },
          'message of a PC not handled yet',
        );
    }
  }

  async #authenticate(
    connection: Connection,
    message: Extract<HostMessage, { type: 'authenticate' }>,
  ): Promise<void> {
    const verified = this.deps.verifyToken(message.accessToken, this.deps.clock());
    const claims = verified?.claims;
    const before = connection.identity;
    // A later token must be of the same PC.
    if (
      verified === undefined ||
      claims === undefined ||
      (before !== undefined && claims.deviceId !== before.deviceId)
    ) {
      return this.#refuse(connection, UNAUTHENTICATED);
    }
    if (this.#tooOld(message.clientVersion)) return this.#refuse(connection, TOO_OLD);
    if (!this.deps.mayRead(claims.deviceId)) return this.#refuse(connection, RATE_LIMITED);
    const identity: Identity = {
      deviceId: claims.deviceId,
      branchId: claims.branchId,
      setupKeyId: claims.setupKeyId,
      expiresAtMs: verified.expiresAtMs,
    };
    const { row, startedAt } = await this.deps.checkOne(identity);
    if (connection.closing) return;
    const refused = refusalOf(row, identity);
    if (refused !== undefined) return this.#refuse(connection, refused);
    connection.identity = identity;
    this.#verified(connection, startedAt);
    if (connection.closing) return;
    clearTimeout(connection.authTimer);
    clearTimeout(connection.expiryTimer);
    connection.expiryTimer = setTimeout(
      () => this.#refuse(connection, UNAUTHENTICATED),
      Math.max(0, identity.expiresAtMs - this.deps.clock().getTime()),
    );
    this.#reported(connection, identity, message.clientVersion);
    this.#send(
      connection,
      serverEvent('host.authenticated', {
        expiresInSeconds: this.#expiresIn(identity),
        heartbeatIntervalSeconds: this.#limits.heartbeatIntervalSeconds,
        serverTime: this.deps.clock().toISOString(),
      }),
    );
  }

  /** The next check, a pause after the last one ended: there is never a second one waiting. */
  #scheduleSweep(): void {
    if (this.#stopping) return;
    this.#sweepTimer = setTimeout(
      () => void this.#sweep().finally(() => this.#scheduleSweep()),
      this.#timings.sweepMs,
    );
  }

  /**
   * One query for every socket: a block, a removal or a revoke is seen at the next one. It is
   * waited for until it settles, so that a slow database is not asked again and again. Meanwhile
   * the sockets' own `staleMs` timers run.
   */
  async #sweep(): Promise<void> {
    const checked = [...this.#connections].flatMap((connection) =>
      connection.identity === undefined || connection.closing
        ? []
        : [{ connection, identity: connection.identity }],
    );
    if (checked.length === 0) return;
    const startedAt = performance.now();
    try {
      const pairs = new Map(
        checked.map(({ identity: { deviceId, setupKeyId } }) => [
          pairKey({ deviceId, setupKeyId }),
          { deviceId, setupKeyId },
        ]),
      );
      const rows = await this.deps.check([...pairs.values()]);
      const tookMs = Math.round(performance.now() - startedAt);
      if (tookMs > this.#timings.loadMs) {
        this.deps.logger.warn({ event: 'host_check_slow', tookMs }, 'host socket check was slow');
      }
      const byPair = new Map(rows.map((row) => [pairKey(row), row]));
      for (const { connection, identity } of checked) {
        // Skipped when the socket has another token by now: the next sweep asks for that one.
        if (connection.closing || connection.identity !== identity) continue;
        const refused = refusalOf(byPair.get(pairKey(identity)), identity);
        if (refused === undefined) this.#verified(connection, startedAt);
        else this.#refuse(connection, refused);
      }
    } catch (err) {
      // Nothing is closed for one failed check: `staleMs` closes what stays unchecked.
      this.deps.logger.warn({ err }, 'host socket check failed');
    }
  }

  /** A good check of this PC began at `startedAt`: the socket is trusted for `staleMs`. */
  #verified(connection: Connection, startedAt: number): void {
    if (startedAt <= connection.verifiedAt) return;
    connection.verifiedAt = startedAt;
    clearTimeout(connection.freshTimer);
    connection.freshTimer = setTimeout(
      () => this.#refuse(connection, UNAVAILABLE),
      Math.max(0, this.#timings.staleMs - (performance.now() - startedAt)),
    );
  }

  #reported(
    connection: Connection,
    identity: Identity,
    clientVersion: string,
    computerName?: string,
  ): void {
    const { deviceId } = identity;
    this.#reports.set(deviceId, {
      deviceId,
      computerName: computerName ?? this.#reports.get(deviceId)?.computerName ?? null,
      ipAddress: connection.ip,
      clientVersion,
    });
  }

  /** Writes what has come in since the last time, in one statement; one write at a time. */
  async #write(): Promise<void> {
    if (this.#writing !== undefined || this.#reports.size === 0) return;
    const reports = [...this.#reports.values()];
    this.#reports = new Map();
    this.#writing = this.deps
      .report(reports)
      // Dropped: the next heartbeat says the same again.
      .catch((err: unknown) => this.deps.logger.warn({ err }, 'PC reports were not stored'))
      .finally(() => {
        this.#writing = undefined;
      });
    await this.#writing;
  }

  #tooOld(clientVersion: string): boolean {
    return compareClientVersions(clientVersion, this.deps.minClientVersion) < 0;
  }

  #expiresIn(identity: Identity): number {
    return Math.max(0, Math.floor((identity.expiresAtMs - this.deps.clock().getTime()) / 1000));
  }

  #send(connection: Connection, message: string): void {
    if (connection.closing || this.#dropSlow(connection)) return;
    connection.socket.send(message);
  }

  /** True when too much is unsent: the socket is then closed rather than buffered for. */
  #dropSlow(connection: Connection): boolean {
    if (connection.closing || connection.socket.bufferedAmount <= HOST_MAX_BUFFERED_BYTES) {
      return false;
    }
    this.deps.logger.warn(
      { event: 'host_socket_slow', deviceId: connection.identity?.deviceId },
      'a PC does not read its socket',
    );
    this.#close(connection, HOST_SOCKET_CLOSE.tryAgainLater);
    return true;
  }

  #refuse(connection: Connection, { code, close }: Refusal): void {
    if (connection.closing) return;
    connection.socket.send(serverEvent('connection.error', { code }));
    this.#close(connection, close);
  }

  #close(connection: Connection, code: number): void {
    if (connection.closing) return;
    this.#retire(connection);
    connection.socket.close(code);
  }

  #retire(connection: Connection): void {
    connection.closing = true;
    clearTimeout(connection.authTimer);
    clearTimeout(connection.idleTimer);
    clearTimeout(connection.expiryTimer);
    clearTimeout(connection.freshTimer);
  }
}

function parseMessage(data: RawData): HostMessage | undefined {
  try {
    const parsed = hostMessage.safeParse(JSON.parse((data as Buffer).toString('utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
