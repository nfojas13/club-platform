import { randomUUID } from 'node:crypto';
import {
  DEFAULT_OUTBOX_RETRY,
  outboxHasAttemptsLeft,
  outboxRetryDelayMs,
  type OutboxRetryPolicy,
} from '@club/domain';
import type { Logger } from 'pino';
import type { ClaimedDelivery, OutboxRepository } from '../db/outbox/index.js';
import {
  CONSUMER_NAME,
  OutboxPermanentError,
  type OutboxConsumer,
  type OutboxEventEnvelope,
} from './consumer.js';
import { summarizeError } from '../common/error-summary.js';

export interface DispatcherOptions {
  /** Deliveries claimed per consumer and round. */
  readonly batchSize: number;
  /** At most this many handlers of one consumer run at once; the others wait their turn. */
  readonly concurrencyPerConsumer: number;
  /** How long a claim lasts. When the worker dies, the delivery is due again after this. */
  readonly leaseMs: number;
  /** A handler that runs longer is treated as failed. Must be shorter than the lease. */
  readonly handlerTimeoutMs: number;
  /** Wait between rounds when nothing was due. */
  readonly pollIntervalMs: number;
  /** How long `stop()` waits for handlers that are running. */
  readonly stopTimeoutMs: number;
  /** A delivery that has been due longer than this raises the lag alert for its consumer. */
  readonly maxPendingAgeMs: number;
  /** How often the lag check runs. */
  readonly lagCheckIntervalMs: number;
  readonly retry: OutboxRetryPolicy;
}

export const DEFAULT_DISPATCHER_OPTIONS: DispatcherOptions = {
  batchSize: 10,
  concurrencyPerConsumer: 10,
  leaseMs: 60_000,
  handlerTimeoutMs: 30_000,
  pollIntervalMs: 1_000,
  stopTimeoutMs: 30_000,
  maxPendingAgeMs: 5 * 60_000,
  lagCheckIntervalMs: 60_000,
  retry: DEFAULT_OUTBOX_RETRY,
};

/** What the lag check found for one consumer. */
export interface OutboxLagFinding {
  readonly consumer: string;
  /** `no_handler`: deliveries are due for a consumer this process has no handler for. */
  readonly kind: 'no_handler' | 'too_old';
  readonly pending: number;
  readonly oldestAgeMs: number;
}

export interface DispatcherDeps {
  readonly random?: () => number;
  /** Called for every finding of the lag check, besides the log line (a metric or an alert). */
  readonly onLag?: (finding: OutboxLagFinding) => void;
}

/**
 * Delivers outbox events to the registered consumers, at least once (ADR 0006). Each consumer has
 * its own loop and its own cap on running handlers, so a consumer that hangs or is slow delays only
 * itself. A loop claims due deliveries with a lease, runs the handlers, and records the result. A
 * worker that is killed leaves its claims behind; they become due when the lease ends. See
 * `consumer.ts` for what a handler must be.
 */
export class OutboxDispatcher {
  readonly #handlers = new Map<string, OutboxConsumer>();
  readonly #options: DispatcherOptions;
  readonly #random: () => number;
  readonly #onLag: ((finding: OutboxLagFinding) => void) | undefined;
  /** The running loops. Cleared only when they have all ended, never by a `stop()` that timed out. */
  #loops: Promise<void> | undefined;
  #stopping = false;
  readonly #wakes = new Map<string, () => void>();
  readonly #running = new Set<Promise<unknown>>();

  constructor(
    private readonly repository: OutboxRepository,
    consumers: readonly OutboxConsumer[],
    private readonly logger: Logger,
    options: Partial<DispatcherOptions> = {},
    deps: DispatcherDeps = {},
  ) {
    this.#options = { ...DEFAULT_DISPATCHER_OPTIONS, ...options };
    this.#random = deps.random ?? Math.random;
    this.#onLag = deps.onLag;
    const o = this.#options;
    if (
      ![
        o.batchSize,
        o.concurrencyPerConsumer,
        o.leaseMs,
        o.handlerTimeoutMs,
        o.pollIntervalMs,
        o.stopTimeoutMs,
        o.maxPendingAgeMs,
        o.lagCheckIntervalMs,
      ].every((n) => Number.isSafeInteger(n) && n > 0) ||
      o.batchSize > 1000 ||
      o.concurrencyPerConsumer > 1000 ||
      o.handlerTimeoutMs >= o.leaseMs
    ) {
      throw new RangeError('invalid outbox dispatcher options');
    }
    for (const consumer of consumers) {
      if (!CONSUMER_NAME.test(consumer.name) || this.#handlers.has(consumer.name)) {
        throw new RangeError('invalid or duplicate outbox consumer name');
      }
      this.#handlers.set(consumer.name, consumer);
    }
  }

  /**
   * Starts one loop per consumer and the lag check. Does nothing when they run. While a `stop()`
   * that timed out still has handlers running, it does nothing either (never two sets of loops).
   */
  start(): void {
    if (this.#loops !== undefined) {
      if (this.#stopping) {
        this.logger.warn('outbox dispatcher cannot start yet: the previous run is still stopping');
      }
      return;
    }
    this.#stopping = false;
    const loops: Promise<void>[] = [...this.#handlers.values()].map((c) => this.#consumerLoop(c));
    loops.push(this.#lagLoop());
    const all: Promise<void> = Promise.all(loops).then(() => {
      if (this.#loops === all) this.#loops = undefined;
    });
    this.#loops = all;
    this.logger.info({ consumers: [...this.#handlers.keys()] }, 'outbox dispatcher started');
  }

  /**
   * Stops claiming and waits for the deliveries that are running, at most `stopTimeoutMs`. What
   * does not finish keeps its lease and is delivered again when it ends (at least once). After a
   * timeout the loops are still known: they end by themselves when the handlers return, and a
   * `start()` before that does nothing.
   */
  async stop(): Promise<void> {
    const loops = this.#loops;
    if (loops === undefined) return;
    this.#stopping = true;
    for (const wake of [...this.#wakes.values()]) wake();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.#options.stopTimeoutMs);
    });
    const outcome = await Promise.race([loops.then(() => 'done' as const), timeout]);
    clearTimeout(timer);
    if (outcome === 'timeout') {
      this.logger.warn(
        { running: this.#running.size },
        'outbox dispatcher stopped with deliveries still running',
      );
    }
    this.logger.info('outbox dispatcher stopped');
  }

  /**
   * One round for every consumer, at the same time: claims and handles what is due, up to the batch
   * size. Returns the number of deliveries handled. The tests call it directly; the loops do not.
   */
  async runOnce(): Promise<number> {
    const counts = await Promise.all(
      [...this.#handlers.values()].map((consumer) =>
        this.#stopping ? Promise.resolve(0) : this.#round(consumer),
      ),
    );
    return counts.reduce((a, b) => a + b, 0);
  }

  /**
   * Looks for consumers that are behind: a delivery due for longer than `maxPendingAgeMs`, or due for a
   * consumer that this process has no handler for. Logs and calls `onLag`; returns the findings.
   * A consumer that is added needs its handler, its backfill and this alert (README, Outbox).
   */
  async checkLag(): Promise<OutboxLagFinding[]> {
    const findings: OutboxLagFinding[] = [];
    let rows: Awaited<ReturnType<OutboxRepository['pendingLag']>>;
    try {
      rows = await this.repository.pendingLag();
    } catch (err) {
      this.logger.error({ error: summarizeError(err) }, 'outbox lag check failed');
      return findings;
    }
    for (const row of rows) {
      const kind = this.#handlers.has(row.consumer) ? 'too_old' : 'no_handler';
      if (kind === 'too_old' && row.oldestAgeMs <= this.#options.maxPendingAgeMs) continue;
      const finding: OutboxLagFinding = {
        consumer: row.consumer,
        kind,
        pending: row.pending,
        oldestAgeMs: Math.round(row.oldestAgeMs),
      };
      findings.push(finding);
      this.logger.error(finding, 'outbox consumer is behind');
      try {
        this.#onLag?.(finding);
      } catch (err) {
        this.logger.error({ error: summarizeError(err) }, 'outbox lag hook failed');
      }
    }
    return findings;
  }

  async #claim(consumer: OutboxConsumer, batchSize: number): Promise<ClaimedDelivery[]> {
    try {
      return await this.repository.claim({
        consumer: consumer.name,
        batchSize,
        leaseMs: this.#options.leaseMs,
        maxAttempts: this.#options.retry.maxAttempts,
        leaseToken: randomUUID(),
      });
    } catch (err) {
      this.logger.error(
        { consumer: consumer.name, error: summarizeError(err) },
        'outbox claim failed',
      );
      return [];
    }
  }

  async #round(consumer: OutboxConsumer): Promise<number> {
    const claimed = await this.#claim(consumer, this.#options.batchSize);
    // A handler of one event does not wait for the others: a slow one holds up only itself.
    await Promise.all(claimed.map((delivery) => this.#track(this.#deliver(consumer, delivery))));
    return claimed.length;
  }

  #track<T>(work: Promise<T>): Promise<T> {
    this.#running.add(work);
    return work.finally(() => this.#running.delete(work));
  }

  async #deliver(consumer: OutboxConsumer, delivery: ClaimedDelivery): Promise<void> {
    const { event, attempts } = delivery;
    const envelope: OutboxEventEnvelope = {
      eventId: event.id,
      type: event.type,
      schemaVersion: event.schemaVersion,
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
      payload: event.payload,
      occurredAt: event.occurredAt,
      attempt: attempts,
    };
    const log = { consumer: consumer.name, eventId: event.id, type: event.type, attempt: attempts };
    try {
      await this.#withTimeout(consumer, envelope);
    } catch (err) {
      await this.#recordFailure(delivery, err, log);
      return;
    }
    try {
      if (!(await this.repository.markDelivered(delivery))) {
        this.logger.warn(log, 'outbox lease was lost before the result was recorded');
      }
    } catch (err) {
      // The delivery stays leased and is delivered again when the lease ends: at least once.
      this.logger.error(
        { ...log, error: summarizeError(err) },
        'outbox result could not be recorded',
      );
    }
  }

  async #withTimeout(consumer: OutboxConsumer, envelope: OutboxEventEnvelope): Promise<void> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new OutboxHandlerTimeoutError());
      }, this.#options.handlerTimeoutMs);
    });
    try {
      // A handler that throws synchronously is a failed delivery too.
      await Promise.race([
        Promise.resolve().then(() => consumer.handle(envelope, controller.signal)),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #recordFailure(
    delivery: ClaimedDelivery,
    err: unknown,
    log: Record<string, unknown>,
  ): Promise<void> {
    const reason = summarizeError(err);
    const retryable = !(err instanceof OutboxPermanentError);
    const retry = this.#options.retry;
    const retryInMs =
      retryable && outboxHasAttemptsLeft(delivery.attempts, retry)
        ? outboxRetryDelayMs(delivery.attempts, retry, this.#random)
        : null;
    try {
      await this.repository.markFailed(delivery, reason, retryInMs);
      if (retryInMs === null) {
        this.logger.error({ ...log, error: reason }, 'outbox delivery failed for good');
      } else {
        this.logger.warn(
          { ...log, error: reason, retryInMs },
          'outbox delivery failed, will retry',
        );
      }
    } catch (recordError) {
      this.logger.error(
        { ...log, error: summarizeError(recordError) },
        'outbox failure could not be recorded',
      );
    }
  }

  /** One consumer: claim what there is room for, run it, repeat. Ends when stopped and drained. */
  async #consumerLoop(consumer: OutboxConsumer): Promise<void> {
    const cap = this.#options.concurrencyPerConsumer;
    const inFlight = new Set<Promise<void>>();
    while (!this.#stopping) {
      let claimedCount = 0;
      const room = cap - inFlight.size;
      if (room > 0) {
        const claimed = await this.#claim(consumer, Math.min(this.#options.batchSize, room));
        claimedCount = claimed.length;
        for (const delivery of claimed) {
          const work: Promise<void> = this.#track(this.#deliver(consumer, delivery)).finally(() => {
            inFlight.delete(work);
            this.#wakes.get(consumer.name)?.();
          });
          inFlight.add(work);
        }
      }
      // Work was found and there is room: ask again at once. Otherwise wait for a poll or for a
      // handler to end.
      if (this.#stopping) break;
      if (claimedCount === 0 || inFlight.size >= cap) {
        await this.#sleep(consumer.name, this.#options.pollIntervalMs);
      }
    }
    await Promise.allSettled([...inFlight]);
  }

  async #lagLoop(): Promise<void> {
    while (!this.#stopping) {
      await this.#sleep('#lag', this.#options.lagCheckIntervalMs);
      if (!this.#stopping) await this.checkLag();
    }
  }

  #sleep(key: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.#wakes.delete(key);
        resolve();
      };
      const timer = setTimeout(done, ms);
      // A handler that ends, or stop(), calls this to end the wait at once.
      this.#wakes.set(key, done);
    });
  }
}

class OutboxHandlerTimeoutError extends Error {
  override readonly name = 'OutboxHandlerTimeoutError';
}
