import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { PgBoss, fromDrizzle, type Db } from 'pg-boss';
import type { Logger } from 'pino';
import { summarizeError } from '../../common/error-summary.js';
import { assertPayloadAllowed } from '../../common/payload-rules.js';
import { LOGGER } from '../../common/tokens.js';
import { JOB_SCHEMA } from '../constants.js';
import { Database, queryableOf, type Transaction } from '../database.js';

export { JOB_SCHEMA };

const QUEUE_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
const MAX_DATA_BYTES = 64 * 1024;

export interface JobStartOptions {
  /**
   * Run pg-boss's own upkeep (expire stuck jobs, retry, delete old ones). One process does it; the
   * worker says true and the API false. It only writes rows: no DDL.
   */
  readonly supervise: boolean;
}

export interface EnqueueOptions {
  /** A job with the same queue and key is not added twice while the first is still waiting. */
  readonly singletonKey?: string;
  /** Do not run before this time (server clock, UTC). */
  readonly startAfter?: Date;
}

export interface JobContext {
  readonly id: string;
  readonly queue: string;
  /** 0 for the first run. */
  readonly retryCount: number;
  readonly signal: AbortSignal;
}

export interface QueueSettings {
  /**
   * `short` keeps one waiting job per singleton key. Policies that need a table or an index of the
   * queue's own are not offered: the application role cannot create them.
   */
  readonly policy?: 'standard' | 'short' | 'singleton' | 'stately' | 'exclusive';
  /** Tries after the first failure. */
  readonly retryLimit?: number;
  readonly retryDelaySeconds?: number;
  readonly retryBackoff?: boolean;
  /** A job that runs longer than this is failed and may be retried. */
  readonly expireInSeconds?: number;
  /** How long a job that nobody has started may wait before it is dropped. Default: 14 days. */
  readonly retentionSeconds?: number;
  /** How long a finished job is kept before it is deleted. Default: 7 days. */
  readonly deleteAfterSeconds?: number;
}

/** Set on every queue, so what pg-boss keeps never depends on its own defaults. */
export const DEFAULT_JOB_RETENTION_SECONDS = 14 * 86_400;
export const DEFAULT_JOB_DELETE_AFTER_SECONDS = 7 * 86_400;

/**
 * Durable jobs on pg-boss (ADR 0002). The jobs live in PostgreSQL, so `enqueue` can run in the
 * transaction of a business change: the job exists only if the change commits.
 *
 * Constraints from the database roles (README "Durable jobs"):
 *  - pg-boss never creates or alters tables here (`migrate: false`, `createSchema: false`):
 *    migration 0007 installs its schema, and `start` refuses to run when it is missing or older.
 *  - It uses this process's own connection pool, so every limit and setting of the pool applies.
 *  - Reindexing and queue statistics, which need DDL, are off.
 *  - Queues are created by `ensureQueue`, without a table of their own (that would be DDL).
 *
 * A job handler can run more than once (a crash, a timeout, a retry): it must be idempotent, like
 * an outbox consumer. Money work still takes its own idempotency key; a job is only the trigger.
 */
@Injectable()
export class JobQueue {
  #boss: PgBoss | undefined;

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  async start(options: JobStartOptions): Promise<void> {
    if (this.#boss !== undefined) return;
    const queryable = queryableOf(this.database);
    // The result is passed on as it is: a statement list ("a; b") gives pg an array of results, and
    // pg-boss knows how to read that.
    const db: Db = { executeSql: (text, values) => queryable.query(text, values) };
    const boss = new PgBoss({
      db,
      schema: JOB_SCHEMA,
      migrate: false,
      createSchema: false,
      supervise: options.supervise,
      schedule: false,
      reindex: false,
      persistQueueStats: false,
      persistWarnings: false,
      useListenNotify: false,
      registerInstance: false,
    });
    // An unhandled 'error' event would end the process.
    boss.on('error', (err: unknown) => {
      this.logger.error({ error: errorName(err) }, 'job queue error');
    });
    await boss.start();
    this.#boss = boss;
    this.logger.info({ supervise: options.supervise }, 'job queue started');
  }

  /** Creates the queue when it does not exist. Safe to call from every process at start-up. */
  async ensureQueue(name: string, settings: QueueSettings = {}): Promise<void> {
    assertQueue(name);
    await this.#started().createQueue(name, {
      retentionSeconds: DEFAULT_JOB_RETENTION_SECONDS,
      deleteAfterSeconds: DEFAULT_JOB_DELETE_AFTER_SECONDS,
      ...settings,
    });
  }

  /**
   * Adds a job in the caller's transaction. Returns its id, or null when `singletonKey` matched a
   * job that is still waiting. `data` carries ids, not secrets or personal data.
   */
  async enqueue(
    tx: Transaction,
    queue: string,
    data: Record<string, unknown>,
    options: EnqueueOptions = {},
  ): Promise<string | null> {
    assertQueue(queue);
    // The size first: the rules read every character.
    if (Buffer.byteLength(JSON.stringify(data), 'utf8') > MAX_DATA_BYTES) {
      throw new RangeError('job data is too large');
    }
    // The same rules as an outbox event: ids, flags and integer minor units, nothing secret or personal.
    try {
      assertPayloadAllowed(data);
      // The singleton key is stored in the job table too: the same rules, as a value.
      if (options.singletonKey !== undefined)
        assertPayloadAllowed({ singletonKey: options.singletonKey });
    } catch (err) {
      throw new RangeError(`invalid job data: ${err instanceof Error ? err.message : 'refused'}`, {
        cause: err,
      });
    }
    return this.#started().send(queue, data, {
      db: fromDrizzle(tx.db, sql),
      ...(options.singletonKey === undefined ? {} : { singletonKey: options.singletonKey }),
      ...(options.startAfter === undefined ? {} : { startAfter: options.startAfter }),
    });
  }

  /** Runs `handler` for each job of the queue, one at a time. A thrown error fails the job. */
  async work(
    queue: string,
    handler: (data: Record<string, unknown>, context: JobContext) => Promise<void>,
    options: { pollingIntervalSeconds?: number } = {},
  ): Promise<void> {
    assertQueue(queue);
    await this.#started().work<Record<string, unknown>>(
      queue,
      { batchSize: 1, pollingIntervalSeconds: options.pollingIntervalSeconds ?? 2 },
      async (jobs) => {
        for (const job of jobs) {
          try {
            await handler(job.data, {
              id: job.id,
              queue: job.name,
              retryCount: job.retryCount,
              signal: job.signal,
            });
          } catch (err) {
            // pg-boss stores the error of a failed job in its table. Keep only its name and code:
            // a message or a stack can hold SQL, a token or a person's data.
            throw summaryError(err);
          }
        }
      },
    );
  }

  /**
   * Runs one upkeep pass now (expire stuck jobs, retry, delete old ones). The worker does this on a
   * timer by itself; tests and operators can ask for it. Rows only, no DDL.
   */
  async maintain(): Promise<void> {
    await this.#started().supervise();
  }

  /** Stops fetching and waits for running jobs (up to `timeoutMs`). The shared pool stays open. */
  async stop(timeoutMs = 20_000): Promise<void> {
    const boss = this.#boss;
    if (boss === undefined) return;
    this.#boss = undefined;
    await boss.stop({ close: false, graceful: true, timeout: timeoutMs });
    this.logger.info('job queue stopped');
  }

  #started(): PgBoss {
    if (this.#boss === undefined) throw new Error('job queue is not started');
    return this.#boss;
  }
}

function summaryError(err: unknown): Error {
  const summary = summarizeError(err);
  const clean = new Error(summary);
  clean.name = 'JobFailed';
  clean.stack = `JobFailed: ${summary}`;
  return clean;
}

function assertQueue(name: string): void {
  if (!QUEUE_NAME.test(name)) throw new RangeError('invalid queue name');
}

function errorName(err: unknown): string {
  return typeof err === 'object' &&
    err !== null &&
    typeof (err as { name?: unknown }).name === 'string'
    ? (err as { name: string }).name
    : 'Error';
}
