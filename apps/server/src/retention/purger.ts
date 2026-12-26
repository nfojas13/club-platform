import type { Logger } from 'pino';
import { summarizeError } from '../common/error-summary.js';

export interface PurgeOutcome {
  readonly removed: number;
  /** False when the run ended (batch cap, shutdown) before a call found nothing left. */
  readonly complete: boolean;
}

export interface PurgeJob {
  /** A fixed name for logs and alerts. */
  readonly name: string;
  /** Removes what is past its retention. `stopping` is asked between batches. */
  purge(stopping: () => boolean): Promise<PurgeOutcome>;
  /** True when a row is still there `graceHours` after it should have been removed. */
  hasOverdueRows(graceHours: number): Promise<boolean>;
}

export type PurgeAlert =
  /** This run of the purge failed. */
  | { readonly event: 'purge_failed'; readonly job: string; readonly error: string }
  /** No run has succeeded for `ALERT_AFTER_HOURS` while this process has been running. */
  | { readonly event: 'purge_stale'; readonly job: string; readonly hours: number }
  /** Rows are `ALERT_AFTER_HOURS` or more past their removal date, whatever the runs reported. */
  | { readonly event: 'purge_overdue'; readonly job: string }
  /** The check for overdue rows could not run. */
  | { readonly event: 'purge_check_failed'; readonly job: string; readonly error: string };

export interface PurgerDeps {
  /** Where a metric or a notification goes, next to the error log. */
  readonly onAlert?: (alert: PurgeAlert) => void;
  /** Milliseconds, for the time since the last success. Monotonic by default. */
  readonly now?: () => number;
  readonly intervalMs?: number;
}

export const PURGE_INTERVAL_MS = 60 * 60 * 1000;
export const ALERT_AFTER_HOURS = 25;
const ALERT_AFTER_MS = ALERT_AFTER_HOURS * 60 * 60 * 1000;

const MESSAGES: Record<PurgeAlert['event'], string> = {
  purge_failed: 'scheduled purge failed',
  purge_stale: 'scheduled purge has not succeeded for too long',
  purge_overdue: 'rows are past their retention period',
  purge_check_failed: 'could not check for rows past their retention period',
};

/**
 * Runs the retention purges (P1-36) when the worker starts and then every hour. A purge only removes
 * what the database agrees is old enough, so a run after downtime, two runs at once and two workers
 * are harmless. Purges run one after another and each failure is its own: nothing here throws.
 */
export class RetentionPurger {
  #timer: NodeJS.Timeout | undefined;
  #current: Promise<void> | undefined;
  #stopping = false;
  readonly #lastSuccess = new Map<string, number>();
  readonly #now: () => number;
  readonly #intervalMs: number;
  readonly #onAlert: PurgerDeps['onAlert'];

  constructor(
    private readonly jobs: readonly PurgeJob[],
    private readonly logger: Logger,
    deps: PurgerDeps = {},
  ) {
    this.#now = deps.now ?? (() => performance.now());
    this.#intervalMs = deps.intervalMs ?? PURGE_INTERVAL_MS;
    this.#onAlert = deps.onAlert;
    // Before the first success, the 25 hours count from the start of the process.
    for (const job of jobs) this.#lastSuccess.set(job.name, this.#now());
  }

  start(): void {
    if (this.#timer !== undefined) return;
    this.#stopping = false;
    void this.runOnce();
    this.#timer = setInterval(() => void this.runOnce(), this.#intervalMs);
    this.#timer.unref();
  }

  /** Waits for the purge that is running; no further batch or job starts. */
  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#current;
  }

  /**
   * One round over all jobs. While a round is still running, no second one starts: the call reports
   * the purges that have gone stale (a hung run would otherwise be silent) and waits for it.
   */
  runOnce(): Promise<void> {
    if (this.#current !== undefined) {
      for (const job of this.jobs) this.#checkStale(job.name);
      return this.#current;
    }
    const run = this.#runAll().finally(() => {
      this.#current = undefined;
    });
    this.#current = run;
    return run;
  }

  async #runAll(): Promise<void> {
    for (const job of this.jobs) {
      if (this.#stopping) return;
      await this.#runJob(job);
    }
  }

  async #runJob(job: PurgeJob): Promise<void> {
    try {
      const { removed, complete } = await job.purge(() => this.#stopping);
      // An incomplete run has made progress; rows left too long are found by the check below.
      this.#lastSuccess.set(job.name, this.#now());
      this.logger.info(
        { event: 'purge_completed', job: job.name, removed, complete },
        'scheduled purge ran',
      );
    } catch (err) {
      this.#alert({ event: 'purge_failed', job: job.name, error: summarizeError(err) });
      this.#checkStale(job.name);
    }
    if (this.#stopping) return;
    // Read from the data, so it also holds across restarts and for a purge that removes nothing.
    try {
      if (await job.hasOverdueRows(ALERT_AFTER_HOURS)) {
        this.#alert({ event: 'purge_overdue', job: job.name });
      }
    } catch (err) {
      this.#alert({ event: 'purge_check_failed', job: job.name, error: summarizeError(err) });
    }
  }

  #checkStale(job: string): void {
    const age = this.#now() - (this.#lastSuccess.get(job) ?? this.#now());
    if (age < ALERT_AFTER_MS) return;
    this.#alert({ event: 'purge_stale', job, hours: Math.floor(age / (60 * 60 * 1000)) });
  }

  #alert(alert: PurgeAlert): void {
    this.logger.error({ ...alert }, MESSAGES[alert.event]);
    const failed = (err: unknown) => {
      this.logger.error(
        { event: 'purge_alert_hook_failed', error: summarizeError(err) },
        'purge alert hook failed',
      );
    };
    try {
      // Not awaited: a slow hook must not hold up the purges. Its rejection is still handled.
      // An async function fits the type too, so look at what came back.
      const sent: unknown = this.#onAlert?.(alert);
      if (sent instanceof Promise) sent.catch(failed);
    } catch (err) {
      failed(err);
    }
  }
}
