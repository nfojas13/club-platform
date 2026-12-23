import type { Logger } from 'pino';
import { summarizeError } from '../common/error-summary.js';
import type { OutboxRepository } from '../db/outbox/index.js';

export interface PurgerOptions {
  /** Delivered deliveries (and the events they leave empty) older than this go. At least 7 (the database enforces it). */
  readonly retentionDays: number;
  /**
   * An event that never had a delivery goes after this. At least 30 (the database enforces it). Long on
   * purpose: whether the outbox is a replayable log is an open question (README, Outbox).
   */
  readonly emptyEventRetentionDays: number;
  /** Rows per call; a run repeats until nothing is left, at most `maxBatches` times. */
  readonly batchLimit: number;
  readonly maxBatches: number;
  readonly intervalMs: number;
}

export const DEFAULT_PURGER_OPTIONS: PurgerOptions = {
  retentionDays: 30,
  emptyEventRetentionDays: 180,
  batchLimit: 5000,
  maxBatches: 100,
  intervalMs: 24 * 60 * 60 * 1000,
};

/**
 * Runs `purge_outbox_2` when the worker starts and then every day. The purge only deletes what is old
 * enough, so a run after downtime, two runs at once or a run twice in a row is harmless (the
 * "idempotent and safe after downtime" rule for scheduled work). Failures are logged, never fatal.
 */
export class OutboxPurger {
  #timer: NodeJS.Timeout | undefined;
  #current: Promise<number> | undefined;
  readonly #options: PurgerOptions;

  constructor(
    private readonly repository: OutboxRepository,
    private readonly logger: Logger,
    options: Partial<PurgerOptions> = {},
  ) {
    this.#options = { ...DEFAULT_PURGER_OPTIONS, ...options };
    const o = this.#options;
    if (
      !Number.isSafeInteger(o.retentionDays) ||
      o.retentionDays < 7 ||
      !Number.isSafeInteger(o.emptyEventRetentionDays) ||
      o.emptyEventRetentionDays < 30 ||
      !Number.isSafeInteger(o.batchLimit) ||
      o.batchLimit < 100 ||
      !Number.isSafeInteger(o.maxBatches) ||
      o.maxBatches < 1
    ) {
      throw new RangeError('invalid outbox retention');
    }
  }

  start(): void {
    if (this.#timer !== undefined) return;
    void this.runOnce();
    this.#timer = setInterval(() => void this.runOnce(), this.#options.intervalMs);
    this.#timer.unref();
  }

  async stop(): Promise<void> {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#current?.catch(() => undefined);
  }

  /** One purge (batches until nothing is left); returns the rows removed (what was removed before a failure). */
  runOnce(): Promise<number> {
    const run = this.#purgeAll();
    this.#current = run;
    return run;
  }

  async #purgeAll(): Promise<number> {
    let total = 0;
    try {
      for (let batch = 0; batch < this.#options.maxBatches; batch++) {
        const removed = await this.repository.purge({
          retentionDays: this.#options.retentionDays,
          emptyEventRetentionDays: this.#options.emptyEventRetentionDays,
          batchLimit: this.#options.batchLimit,
        });
        total += removed;
        if (removed === 0) break;
      }
      this.logger.info({ removed: total }, 'outbox purged');
    } catch (err) {
      this.logger.error({ error: summarizeError(err), removed: total }, 'outbox purge failed');
    }
    return total;
  }
}
