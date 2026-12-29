import { AsyncLocalStorage } from 'node:async_hooks';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient, type QueryConfig } from 'pg';
import type { Logger } from 'pino';
import type { AppConfig } from '../common/config/config.js';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { parsePostgresUrl, pgConnection } from '../common/config/connection-url.js';
import { ConnectionShare } from './connection-share.js';
import {
  DatabaseQueryError,
  TransactionAbortedError,
  TransactionConflictError,
  TransactionPoisonedError,
} from './errors.js';
import type { Queryable } from './sql-format.js';
import { backoffDelayMs, retryableSqlState } from './retry.js';

export type IsolationLevel = 'read committed' | 'repeatable read' | 'serializable';

/** Fixed texts only: nothing from the caller is ever put into the BEGIN statement. */
const BEGIN: Readonly<Record<IsolationLevel, string>> = {
  'read committed': 'BEGIN ISOLATION LEVEL READ COMMITTED',
  'repeatable read': 'BEGIN ISOLATION LEVEL REPEATABLE READ',
  serializable: 'BEGIN ISOLATION LEVEL SERIALIZABLE',
};

/** Transactions that must not commit, whatever the work returns. */
const poisoned = new WeakSet<object>();
/** The `db` handles that `withTransaction` made. A copy of the Transaction object shares its handle. */
const live = new WeakSet<object>();

/** True only for a Transaction (or a copy of one) that `withTransaction` handed out. */
export function isLiveTransaction(tx: unknown): tx is Transaction {
  return typeof tx === 'object' && tx !== null && live.has((tx as Transaction).db);
}

/**
 * Marks the transaction as failed: `withTransaction` rolls back and throws `TransactionPoisonedError`
 * even if the work caught the error and returned. A service that must not let a change commit
 * without its audit entry calls this before it throws.
 */
export function poisonTransaction(tx: Transaction): void {
  // Keyed on the handle, not on the wrapper, so that `{ ...tx }` or `{ db: tx.db }` is the same transaction.
  poisoned.add(tx.db);
}

export interface TransactionOptions {
  /** Required: every transaction states what it needs, there is no hidden default. */
  readonly isolation: IsolationLevel;
  readonly readOnly?: boolean;
  /** Overrides `DB_TX_MAX_ATTEMPTS` for this transaction (1 means: never retry). */
  readonly maxAttempts?: number;
  /** Longest the transaction may take in all, retries and waits included. Overrides `DB_TX_BUDGET_MS`. */
  readonly budgetMs?: number;
}

/** What a repository gets inside a transaction. All its statements run on one connection. */
export interface Transaction {
  readonly db: NodePgDatabase;
}

/** The part of `pg.Pool` that Database uses, so that unit tests can supply a fake. */
export type PoolLike = Pick<Pool, 'connect' | 'end' | 'query' | 'on'>;

export interface DatabaseDeps {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly now?: () => number;
  /** Default budget of a transaction in milliseconds. */
  readonly budgetMs?: number;
}

const MAX_ATTEMPTS_LIMIT = 10;

/**
 * How much longer than `statement_timeout` the client waits for an answer. PostgreSQL ends a
 * statement that runs too long first, with an SQLSTATE; the client only gives up on a database that
 * does not answer at all, so no statement the server allows is cut off. The pool is used by the API
 * and the worker. Migrations, role set-up and the schema check connect on their own.
 */
export const QUERY_TIMEOUT_MARGIN_MS = 5_000;
/** The message of the error that `pg` makes when `query_timeout` runs out; it has no code. */
const UNANSWERED_MESSAGE = 'Query read timeout';

/**
 * The application's connection to PostgreSQL. Only repositories use it; Drizzle and `pg` are
 * imported nowhere else (eslint enforces this outside `src/db`).
 */
export class Database {
  readonly #pool: PoolLike;
  readonly #logger: Logger;
  readonly #defaultAttempts: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: () => number;
  readonly #now: () => number;
  readonly #budgetMs: number;
  #closed = false;
  /** Set while work runs that may only use a share of the pool (see `connectionShare`). */
  readonly #share = new AsyncLocalStorage<{ share: ConnectionShare; waitMs: number }>();

  constructor(pool: PoolLike, logger: Logger, defaultAttempts: number, deps: DatabaseDeps = {}) {
    this.#pool = pool;
    this.#logger = logger;
    this.#defaultAttempts = defaultAttempts;
    this.#sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#random = deps.random ?? Math.random;
    this.#now = deps.now ?? Date.now;
    this.#budgetMs = deps.budgetMs ?? 30_000;
    queryables.set(this, {
      query: (text, values) => this.#plain(() => pool.query(text, values)),
    });
    // An idle client can fail (the server restarted). Without a listener that crashes the process.
    this.#pool.on('error', (err) => {
      this.#logger.warn({ err }, 'idle database connection failed');
    });
  }

  static fromConfig(config: AppConfig, logger: Logger): Database {
    const settings = config.database;
    const pool = new Pool({
      // Field by field, so that nothing in the URL can add a setting of its own.
      ...pgConnection(parsePostgresUrl(config.databaseUrl)),
      max: settings.poolMax,
      idleTimeoutMillis: settings.idleTimeoutMs,
      connectionTimeoutMillis: settings.connectionTimeoutMs,
      statement_timeout: settings.statementTimeoutMs,
      // Without this a query that is never answered keeps its connection for ever.
      query_timeout: settings.statementTimeoutMs + QUERY_TIMEOUT_MARGIN_MS,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      lock_timeout: settings.lockTimeoutMs,
      idle_in_transaction_session_timeout: settings.idleInTransactionTimeoutMs,
      application_name: 'club-server',
      // Money and time are UTC in the database; the session never uses a local zone.
      options: '-c TimeZone=UTC -c search_path=public',
    });
    return new Database(pool, logger, settings.transactionMaxAttempts, {
      budgetMs: settings.transactionBudgetMs,
    });
  }

  /**
   * A part of the pool for one kind of work, so that the rest stays free for everything else when
   * that work meets a slow or silent database. All transactions started through the returned
   * function hold at most `max` connections together; a further one waits up to its `waitMs`,
   * then fails; with `maxWaiting` waiting, one more fails at once. Plain pool queries (`ping`) are
   * not counted.
   */
  connectionShare(
    max: number,
    maxWaiting?: number,
  ): <T>(waitMs: number, work: () => Promise<T>) => Promise<T> {
    const share = new ConnectionShare(max, maxWaiting);
    return (waitMs, work) => this.#share.run({ share, waitMs }, work);
  }

  /**
   * Runs `work` in one transaction and commits when it returns. A deadlock (40P01) or a
   * serialization failure (40001) rolls back and runs `work` again, up to the attempt limit, after
   * a random wait that grows with each attempt. Any other error rolls back and is thrown as it is.
   * When the limit is reached, a TransactionConflictError says so, without SQL or values.
   *
   * `work` may run more than once, so it must not have effects outside the database (no HTTP call,
   * no message sent) and must not keep state from an earlier run.
   */
  async withTransaction<T>(
    options: TransactionOptions,
    work: (tx: Transaction) => Promise<T>,
  ): Promise<T> {
    const begin = BEGIN[options.isolation] as string | undefined;
    if (begin === undefined) throw new TypeError('Unknown transaction isolation level');
    const maxAttempts = Math.min(
      MAX_ATTEMPTS_LIMIT,
      Math.max(1, Math.trunc(finiteOr(options.maxAttempts, this.#defaultAttempts))),
    );
    const budgetMs = finiteOr(options.budgetMs, this.#budgetMs);
    const startedAt = this.#now();
    const statement = options.readOnly === true ? `${begin} READ ONLY` : begin;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#runOnce(statement, work);
      } catch (err) {
        const sqlState = retryableSqlState(err);
        if (sqlState === undefined) throw safeError(err);
        if (attempt >= maxAttempts) {
          this.#logger.error({ sqlState, attempts: attempt }, 'transaction conflict, giving up');
          throw new TransactionConflictError(sqlState, attempt);
        }
        const waitMs = backoffDelayMs(attempt, this.#random);
        if (this.#now() - startedAt + waitMs >= budgetMs) {
          this.#logger.error(
            { sqlState, attempts: attempt },
            'transaction budget used up, giving up',
          );
          throw new TransactionConflictError(sqlState, attempt);
        }
        this.#logger.warn({ sqlState, attempt, waitMs }, 'transaction conflict, retrying');
        await this.#sleep(waitMs);
      }
    }
  }

  async #runOnce<T>(begin: string, work: (tx: Transaction) => Promise<T>): Promise<T> {
    const limit = this.#share.getStore();
    const leave = await limit?.share.enter(limit.waitMs);
    try {
      return await this.#onConnection(begin, work);
    } finally {
      leave?.();
    }
  }

  async #onConnection<T>(begin: string, work: (tx: Transaction) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    // Set when the connection may be in an unknown state: it is then closed, not reused.
    let discard: Error | undefined;
    // A checked-out client that loses its connection (for example when PostgreSQL ends an idle
    // transaction) emits 'error'. Without a listener that would crash the process.
    const onError = (err: Error) => {
      discard = err;
      this.#logger.warn({ err }, 'database connection failed during a transaction');
    };
    client.on('error', onError);
    // Set when a statement got no answer. It may still be running: nothing more is sent (a ROLLBACK
    // would only wait behind it) and the connection is closed, even when the work caught the error.
    let unanswered: Error | undefined;
    const query = async (...args: unknown[]): Promise<unknown> => {
      // It would only wait behind the lost one, for as long again.
      if (unanswered !== undefined) throw unanswered;
      try {
        return await (client.query as (...a: unknown[]) => Promise<unknown>).apply(client, args);
      } catch (err) {
        if (err instanceof Error && err.message === UNANSWERED_MESSAGE) unanswered ??= err;
        throw err;
      }
    };
    try {
      try {
        await query(begin);
      } catch (err) {
        discard = asError(err);
        throw err;
      }
      try {
        // Drizzle uses nothing of the client but `query`.
        const tx: Transaction = { db: drizzle({ client: { query } as unknown as PoolClient }) };
        live.add(tx.db);
        const result = await work(tx);
        if (poisoned.has(tx.db)) throw new TransactionPoisonedError();
        // Never COMMIT after a lost statement: the work does not know whether it ran.
        if (unanswered !== undefined) throw unanswered;
        const committed = await query('COMMIT');
        // Work that catches a failed statement and goes on leaves the transaction aborted, and
        // PostgreSQL then answers COMMIT with ROLLBACK. Nothing was saved: that is a failure.
        if ((committed as { command?: unknown } | undefined)?.command === 'ROLLBACK') {
          throw new TransactionAbortedError();
        }
        return result;
      } catch (err) {
        if (unanswered === undefined) {
          try {
            // After a failed COMMIT, or a deadlock, PostgreSQL has already rolled back: this is then a no-op.
            await query('ROLLBACK');
          } catch (rollbackError) {
            discard = asError(rollbackError);
          }
        }
        throw err;
      }
    } finally {
      if (unanswered !== undefined) {
        discard = unanswered;
        // If the lost statement was the COMMIT, the change may or may not have been saved. The
        // caller gets an error; only a request with an idempotency key is safe to repeat.
        this.#logUnanswered();
      }
      client.off('error', onError);
      client.release(discard);
    }
  }

  /**
   * `SELECT 1` with a timeout, for the readiness check. Resolves false when it fails or is slow.
   * An unanswered one gives its connection up after the same time, so that repeated checks of a
   * silent database cannot fill the pool.
   */
  async ping(timeoutMs = 1500): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      });
      // `query_timeout` of one query is read by `pg` but missing from its types.
      const probe: QueryConfig & { query_timeout: number } = {
        text: 'SELECT 1',
        query_timeout: timeoutMs,
      };
      const answer = this.#plain(() => this.#pool.query(probe)).then(() => true as const);
      return await Promise.race([answer, timeout]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A query on the pool outside a transaction; one that is never answered is logged. */
  async #plain<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof Error && err.message === UNANSWERED_MESSAGE) this.#logUnanswered();
      throw err;
    }
  }

  #logUnanswered(): void {
    this.#logger.error(
      { event: 'database_query_unanswered' },
      'the database did not answer in time',
    );
  }

  /** Waits for running queries and closes every connection. Calling it again does nothing. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#pool.end();
  }
}

const queryables = new WeakMap<Database, Queryable>();

/**
 * A plain query on the pool, outside any transaction, for the start-up checks and for tests.
 * Deliberately not a method of Database and not exported from the index: repositories use
 * `withTransaction`.
 */
export function queryableOf(db: Database): Queryable {
  const queryable = queryables.get(db);
  if (queryable === undefined) throw new Error('unknown database');
  return queryable;
}

/** The value, or the fallback when it is missing, NaN or infinite. */
const finiteOr = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) ? value : fallback;

const asError = (err: unknown): Error => (err instanceof Error ? err : new Error('database error'));

interface PgErrorFields {
  readonly code?: unknown;
  readonly constraint?: unknown;
  readonly table?: unknown;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** Replaces Drizzle's query error, which carries SQL and parameters, with a DatabaseQueryError. */
function safeError(err: unknown): unknown {
  if (!(err instanceof DrizzleQueryError)) return err;
  const pg = (
    typeof err.cause === 'object' && err.cause !== null ? err.cause : {}
  ) as PgErrorFields;
  return new DatabaseQueryError(text(pg.code) ?? 'unknown', text(pg.constraint), text(pg.table));
}
