import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { HOST_SOCKET_LIMITS } from '@club/contracts';
import { observeAvailability, silentLongEnough, type ServerAvailability } from '@club/domain';
import type { Logger } from 'pino';
import { LOGGER } from '../../common/tokens.js';
import { uuidv7 } from '../../common/uuid7.js';
import { Database, type Transaction } from '../../db/index.js';
import {
  lostSessionRepository as repo,
  type SilentSession,
} from '../../db/lost-session-repository.js';
import { AuditService } from '../audit/index.js';
import { auditContextForLostSessions } from '../auth/index.js';
import type { DevicesConfig } from './devices.config.js';
import { DEVICES_CONFIG } from './devices.tokens.js';
import { LiveHosts } from './live-hosts.js';

/** Silence after which a session is pending: three missed heartbeats (ADR 0024). */
const PENDING_AFTER_MS = HOST_SOCKET_LIMITS.idleTimeoutMs;

export interface LostSessionsResult {
  /** Sessions this run made pending. */
  readonly pending: readonly string[];
  /** Sessions this run ended (`connection_lost`). */
  readonly ended: readonly string[];
}

/**
 * Makes the sessions of silent PCs pending and ends those past the branch's offline timeout
 * (P2-12, ADR 0024). It runs in the API process, which owns the sockets and knows since when it
 * could hear them: nothing is held against a PC for a time in which this job did not see the
 * server working (start, database down, stall). A PC whose socket answers is never silent.
 *
 * `runOnce` may run twice at once and may be killed: every change is conditional and committed
 * with its event and audit entry. Time seams: `DevicesConfig.monotonicNow` for how long the
 * server has been available, `devices.last_seen_at` for how long a PC has been silent.
 */
@Injectable()
export class LostSessions implements OnApplicationBootstrap, OnModuleDestroy {
  #availability: ServerAvailability | undefined;
  #timer: NodeJS.Timeout | undefined;
  #running: Promise<unknown> | undefined;
  #stopped = false;

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(LiveHosts) private readonly live: LiveHosts,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(DEVICES_CONFIG) private readonly config: DevicesConfig,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  onApplicationBootstrap(): void {
    this.#schedule();
  }

  async onModuleDestroy(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    await this.#running;
  }

  /** One round. It rejects when the database fails, and availability then starts again. */
  async runOnce(): Promise<LostSessionsResult> {
    try {
      const pending = await this.#transaction((tx) => this.#markPending(tx));
      const ended = await this.#transaction((tx) => this.#end(tx));
      return { pending, ended };
    } catch (err) {
      this.#availability = undefined;
      throw err;
    }
  }

  /** The next round, a pause after the last one ended. */
  #schedule(): void {
    if (this.#stopped || this.config.lostSessions.intervalMs === 0) return;
    this.#timer = setTimeout(() => {
      this.#running = this.runOnce()
        .catch((err: unknown) =>
          this.logger.warn({ err, event: 'lost_sessions_failed' }, 'lost session check failed'),
        )
        .finally(() => this.#schedule());
    }, this.config.lostSessions.intervalMs);
  }

  #transaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.database.withTransaction({ isolation: 'read committed' }, work);
  }

  async #markPending(tx: Transaction): Promise<string[]> {
    const due = await this.#due(tx, 'active', PENDING_AFTER_MS);
    if (due.length === 0) return [];
    return repo.markPending(
      tx,
      due.map(({ sessionId }) => ({ sessionId, eventId: uuidv7(Date.now()) })),
    );
  }

  async #end(tx: Transaction): Promise<string[]> {
    const due = await this.#due(tx, 'pending', 'offline_timeout');
    if (due.length === 0) return [];
    const ended = new Set(
      await repo.endPending(
        tx,
        due.map((s) => s.sessionId),
        () => uuidv7(Date.now()),
      ),
    );
    for (const session of due.filter((s) => ended.has(s.sessionId))) {
      await this.audit.record(tx, auditContextForLostSessions(), {
        action: 'session.ended',
        entity: { type: 'session', id: session.sessionId },
        branchId: session.branchId,
        changes: {
          endReason: { new: 'connection_lost' },
          stationId: { new: session.stationId },
        },
      });
    }
    return [...ended];
  }

  /**
   * The sessions due for a change, with their PCs locked. Availability is observed here, after
   * the locks: a stall or a long wait before them is then seen.
   */
  async #due(
    tx: Transaction,
    status: 'active' | 'pending',
    after: number | 'offline_timeout',
  ): Promise<SilentSession[]> {
    const found = await repo.silent(tx, status, after);
    let locked: SilentSession[] = [];
    if (found.length > 0) {
      const devices = await repo.lockDevices(
        tx,
        [...new Set(found.map((s) => s.branchId))],
        found.map((s) => s.deviceId),
      );
      // Read again in a new statement: a heartbeat or a change may have been committed meanwhile.
      if (devices.length > 0) locked = await repo.silent(tx, status, after, devices);
    }
    const dbNow = await repo.clock(tx);
    const now = this.config.monotonicNow();
    this.#availability = observeAvailability(
      this.#availability,
      now,
      dbNow,
      this.config.lostSessions.maxGapMs,
    );
    const availableFor = now - this.#availability.since;
    // Under the PC's lock: an admission has either claimed its socket by now or not committed yet.
    return locked.filter(
      (s) =>
        !this.live.isLive(s.deviceId, s.bootId) &&
        silentLongEnough(
          s.silentMs,
          availableFor,
          after === 'offline_timeout' ? s.offlineTimeoutMs : after,
        ),
    );
  }
}
