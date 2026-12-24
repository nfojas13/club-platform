import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { ProblemException } from '../common/errors/problem.js';
import { LOGGER } from '../common/tokens.js';
import { Database, type Transaction } from './database.js';
import {
  IdempotencyCodes,
  type IdempotencyScope,
  isIssuedScope,
  isValidIdempotencyKey,
  refuseToStore,
  type UserTextField,
  sameHash,
} from './idempotency-request.js';

/**
 * Idempotent operations (rule 11). One request, one key: the operation, the stored key and the
 * stored response commit together or not at all. The rules for services that use this are in
 * apps/server/README.md ("Rules for services (idempotency)").
 *
 * Concurrency, in two layers:
 *  A. In this process, a single flight per (scope, key): only one request per key holds a database
 *     connection. The others wait for it (bounded by `waitMs`), then run the normal path, which
 *     finds the stored row and replays it. A burst of retries cannot drain the pool.
 *  B. Across processes (READ COMMITTED), the transaction first takes `pg_advisory_xact_lock` on a
 *     hash of (scope, key), with a short `lock_timeout` that applies to that statement only.
 *     Same-key requests queue; other keys do not wait. After the lock, a fresh statement snapshot
 *     sees the winner's committed row: same request hash -> replay, different -> 422. Otherwise
 *     the operation runs, then `INSERT ... ON CONFLICT DO NOTHING` stores key and response. An
 *     insert that stores nothing rolls the operation back. A thrown error rolls everything back
 *     and stores nothing, so the same key can be retried.
 * Only READ COMMITTED works: under REPEATABLE READ the snapshot is taken before the wait.
 *
 * Expiry: a stored key is valid for 24 hours, but a row is removed only when `purge()` runs (the
 * database never lets the application delete). Until then a replay still answers. A key cannot be
 * stored twice, so a purge that does not run delays re-execution; it never double-executes.
 * Keys are purged after 24 hours, so idempotency is never the only guard of a money operation.
 *
 * What may be stored: only a 2xx response, and only what `refuseToStore` accepts (no token, hash,
 * secret, PIN, card or wallet number, email, phone, credential-shaped string). A body of
 * `undefined` is stored as null (for a 204).
 */

/** The database CHECK refuses `octet_length(response_body::text) >= 262144`. */
export const MAX_RESPONSE_BYTES = 262_144;
export const IDEMPOTENCY_RETENTION_HOURS = 24;
const DEFAULT_WAIT_MS = 5000;
const DEFAULT_LOCK_WAIT_MS = 2000;

export type JsonValue =
  string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface IdempotentResult {
  /** 200-299. Failures are thrown, which rolls back and stores nothing. */
  readonly status: number;
  /** `undefined` is stored as null. */
  readonly body?: JsonValue | undefined;
  /** Top-level fields of `body` that hold user-typed text (see `refuseToStore`). */
  readonly userText?: readonly UserTextField[];
}

export interface IdempotentOutcome {
  readonly status: number;
  readonly body: JsonValue;
  /** True when this is the stored response of an earlier request and the operation did not run. */
  readonly replayed: boolean;
}

/**
 * The response cannot be stored. The operation was rolled back. The reason is for the log only:
 * the HTTP error is a plain 500 and the request is never retried by the server.
 */
export class IdempotencyResponseError extends Error {
  constructor(
    readonly reason: 'too_large' | 'not_storable' | 'secret_key' | 'secret_value' | 'bad_status',
  ) {
    super(`The response cannot be stored for idempotency (${reason})`);
    this.name = 'IdempotencyResponseError';
  }
}

export interface IdempotencyOptions {
  readonly logger?: Logger;
  /** Longest a request waits for another one in this process with the same key. */
  readonly waitMs?: number;
  /** `lock_timeout` for the advisory lock statement only (other processes with the same key). */
  readonly lockWaitMs?: number;
}

/**
 * What is stored for a key: nothing, the success of this very request, or that of another one.
 */
export type StoredMatch = 'none' | 'same_request' | 'other_request';

export const idempotencyKeyReused = (): ProblemException =>
  new ProblemException(
    422,
    IdempotencyCodes.reused,
    'The Idempotency-Key was already used with a different request.',
  );

type StoredRow = {
  request_hash: string;
  response_status: number;
  response_body: JsonValue;
};

const flights = new WeakMap<Database, Map<string, Promise<unknown>>>();
const waiting = new WeakMap<Database, Map<string, number>>();
/** Requests that may wait behind one running request of the same key; the rest get 409 at once. */
export const MAX_WAITERS_PER_KEY = 32;

const inProgress = () =>
  new ProblemException(
    409,
    IdempotencyCodes.inProgress,
    'A request with the same Idempotency-Key is still running. Retry shortly.',
  );

/** Waits until no request of this process with this id is running, or throws 409 after `waitMs`. */
async function singleFlight<T>(
  database: Database,
  id: string,
  waitMs: number,
  run: () => Promise<T>,
): Promise<T> {
  let map = flights.get(database);
  if (map === undefined) flights.set(database, (map = new Map<string, Promise<unknown>>()));
  let counts = waiting.get(database);
  if (counts === undefined) waiting.set(database, (counts = new Map<string, number>()));
  const deadline = Date.now() + waitMs;
  let counted = false;
  try {
    for (;;) {
      const running = map.get(id);
      if (running === undefined) break;
      if (!counted) {
        const n = counts.get(id) ?? 0;
        if (n >= MAX_WAITERS_PER_KEY) throw inProgress();
        counts.set(id, n + 1);
        counted = true;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw inProgress();
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, left);
      });
      try {
        await Promise.race([running.then(noop, noop), timeout]);
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    if (counted) {
      const n = (counts.get(id) ?? 1) - 1;
      if (n <= 0) counts.delete(id);
      else counts.set(id, n);
    }
  }
  // No await between the check above and this line: only one waiter can take the turn.
  const mine = run();
  map.set(id, mine);
  try {
    return await mine;
  } finally {
    if (map.get(id) === mine) map.delete(id);
  }
}

const noop = (): void => undefined;

function sqlStateOf(err: unknown): string | undefined {
  for (let depth = 0; depth < 3 && typeof err === 'object' && err !== null; depth++) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    err = (err as { cause?: unknown }).cause;
  }
  return undefined;
}

@Injectable()
export class IdempotencyService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  /**
   * Runs `operation` once per (scope, key). `operation` gets the transaction and must do all of
   * its writes through it, and nothing outside the database: it may run again after a deadlock.
   * An error it throws rolls everything back and is rethrown unchanged.
   */
  run(
    params: { scope: IdempotencyScope; key: string; requestHash: string },
    operation: (tx: Transaction) => Promise<IdempotentResult>,
  ): Promise<IdempotentOutcome> {
    return withIdempotency(this.database, params, operation, { logger: this.logger });
  }

  /**
   * Reads what is stored for (scope, key), without running anything and without waiting for a
   * request that is still running. Only for an operation whose own checks would refuse a repeat of
   * a success (a password change: the old password is no longer the current one). `'none'` is no
   * promise: the operation must still go through `run`.
   */
  async lookup(params: {
    scope: IdempotencyScope;
    key: string;
    requestHash: string;
  }): Promise<StoredMatch> {
    const { scope, key, requestHash } = params;
    assertParams(scope, key, requestHash);
    return this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      async (tx) => {
        const found = await tx.db.execute<{ request_hash: string }>(
          sql`SELECT request_hash FROM idempotency_keys WHERE scope = ${scope.value} AND key = ${key}`,
        );
        const stored = found.rows[0];
        if (stored === undefined) return 'none';
        return sameHash(stored.request_hash, requestHash) ? 'same_request' : 'other_request';
      },
    );
  }

  /** Deletes keys older than 24 hours (the database never deletes newer ones). Safe to run at any time. */
  purge(retentionHours = IDEMPOTENCY_RETENTION_HOURS): Promise<number> {
    return purgeIdempotencyKeys(this.database, retentionHours, this.logger);
  }
}

function assertParams(scope: IdempotencyScope, key: string, requestHash: string): void {
  // A raw string must never become a scope (see idempotencyScope).
  if (!isIssuedScope(scope)) throw new TypeError('Invalid idempotency scope');
  if (!isValidIdempotencyKey(key) || !/^[0-9a-f]{64}$/.test(requestHash)) {
    throw new TypeError('Invalid idempotency parameters');
  }
}

export async function withIdempotency(
  database: Database,
  params: { scope: IdempotencyScope; key: string; requestHash: string },
  operation: (tx: Transaction) => Promise<IdempotentResult>,
  options: IdempotencyOptions = {},
): Promise<IdempotentOutcome> {
  const { scope, key, requestHash } = params;
  assertParams(scope, key, requestHash);
  const lockWaitMs = Math.trunc(options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS);
  if (!Number.isInteger(lockWaitMs) || lockWaitMs < 1 || lockWaitMs > 60_000) {
    throw new RangeError('Invalid idempotency lock wait');
  }
  const id = createHash('sha256').update(`${scope.value}\u001f${key}`).digest('hex');
  return singleFlight(database, id, options.waitMs ?? DEFAULT_WAIT_MS, () =>
    database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      await lockKey(tx, scope.value, key, lockWaitMs);
      const existing = await tx.db.execute<StoredRow>(
        sql`SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE scope = ${scope.value} AND key = ${key}`,
      );
      const stored = existing.rows[0];
      if (stored !== undefined) {
        if (!sameHash(stored.request_hash, requestHash)) {
          throw idempotencyKeyReused();
        }
        options.logger?.info({ event: 'idempotency_replay' }, 'idempotent request replayed');
        return { status: stored.response_status, body: stored.response_body, replayed: true };
      }

      const result = await operation(tx);
      const body = result.body === undefined ? null : result.body;
      if (!Number.isInteger(result.status) || result.status < 200 || result.status > 299) {
        throw new IdempotencyResponseError('bad_status');
      }
      const refusal = refuseToStore(body, result.userText);
      if (refusal !== undefined) throw new IdempotencyResponseError(refusal);
      const text = JSON.stringify(body);
      // jsonb text is longer than the JSON text (spaces after ':' and ','), and the CHECK counts it.
      const size = await tx.db.execute<{ n: number }>(
        sql`SELECT octet_length(${text}::jsonb::text) AS n`,
      );
      if (Number(size.rows[0]?.n) >= MAX_RESPONSE_BYTES) {
        throw new IdempotencyResponseError('too_large');
      }
      const inserted = await tx.db.execute<StoredRow>(
        sql`INSERT INTO idempotency_keys (scope, key, request_hash, response_status, response_body)
            VALUES (${scope.value}, ${key}, ${requestHash}, ${result.status}, ${text}::jsonb)
            ON CONFLICT (scope, key) DO NOTHING
            RETURNING request_hash, response_status, response_body`,
      );
      const row = inserted.rows[0];
      // Cannot happen while the lock is held; if it does, roll the operation back.
      if (row === undefined) throw new IdempotencyResponseError('not_storable');
      // The stored form is returned, so the first answer and every replay are identical.
      return { status: row.response_status, body: row.response_body, replayed: false };
    }),
  );
}

/**
 * Takes the advisory lock with a short lock_timeout that is in force for this statement only. Only
 * a timeout of this statement becomes 409; a lock timeout inside the operation is not touched.
 */
async function lockKey(tx: Transaction, scope: string, key: string, waitMs: number): Promise<void> {
  // waitMs is a checked integer, never caller text.
  await tx.db.execute(sql.raw(`SET LOCAL lock_timeout = ${waitMs}`));
  try {
    await tx.db.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'idem:' + scope + '\u001f' + key}, 0))`,
    );
  } catch (err) {
    if (sqlStateOf(err) === '55P03') throw inProgress();
    throw err;
  }
  // Back to the connection's own setting for the operation.
  await tx.db.execute(sql`RESET lock_timeout`);
}

/** Calls `purge_idempotency_keys`; the database enforces the 24 hour minimum. Returns the rows deleted. */
export async function purgeIdempotencyKeys(
  database: Database,
  retentionHours = IDEMPOTENCY_RETENTION_HOURS,
  logger?: Logger,
): Promise<number> {
  if (!Number.isInteger(retentionHours) || retentionHours < IDEMPOTENCY_RETENTION_HOURS) {
    throw new RangeError('Idempotency retention must be a whole number of at least 24 hours');
  }
  const removed = await database.withTransaction({ isolation: 'read committed' }, async (tx) => {
    const res = await tx.db.execute<{ n: string }>(
      sql`SELECT purge_idempotency_keys(make_interval(hours => ${retentionHours}))::text AS n`,
    );
    return Number(res.rows[0]?.n ?? 0);
  });
  logger?.info({ event: 'idempotency_purged', removed }, 'idempotency keys purged');
  return removed;
}
