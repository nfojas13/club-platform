import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { captureLogger, FAKE_SECRET } from '../../test/helpers.js';
import { ConnectionShareBusyError } from './connection-share.js';
import { Database, queryableOf, type PoolLike } from './database.js';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { DatabaseQueryError, TransactionAbortedError, TransactionConflictError } from './errors.js';

const pgError = (code: string, message = 'boom') => Object.assign(new Error(message), { code });

interface FakeClient {
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
  query: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
}

/** `script` decides what each statement does; the statements are recorded in `statements`. */
function fakePool(script: (text: string, call: number) => unknown = () => undefined) {
  const statements: string[] = [];
  const clients: FakeClient[] = [];
  let call = 0;
  const pool = {
    connect: vi.fn(() => {
      const client: FakeClient = {
        query: vi.fn((text: string) => {
          statements.push(text);
          try {
            return Promise.resolve(script(text, call++) ?? { rows: [] });
          } catch (err) {
            return Promise.reject(err as Error);
          }
        }),
        release: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
      };
      clients.push(client);
      return Promise.resolve(client);
    }),
    end: vi.fn(() => Promise.resolve()),
    query: vi.fn(() => Promise.resolve({ rows: [] })),
    on: vi.fn(),
  };
  return { pool: pool as unknown as PoolLike & typeof pool, statements, clients };
}

function database(pool: PoolLike, attempts = 3) {
  const { logger, capture } = captureLogger();
  const sleeps: number[] = [];
  const db = new Database(pool, logger, attempts, {
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    random: () => 0.5,
  });
  return { db, sleeps, capture };
}

describe('withTransaction', () => {
  it('begins with the isolation level, commits and releases the connection', async () => {
    const { pool, statements, clients } = fakePool();
    const { db } = database(pool);
    const result = await db.withTransaction({ isolation: 'serializable' }, () =>
      Promise.resolve(42),
    );
    expect(result).toBe(42);
    expect(statements).toEqual(['BEGIN ISOLATION LEVEL SERIALIZABLE', 'COMMIT']);
    expect(clients[0]?.release).toHaveBeenCalledWith(undefined);
  });

  it.each([
    ['read committed', 'BEGIN ISOLATION LEVEL READ COMMITTED'],
    ['repeatable read', 'BEGIN ISOLATION LEVEL REPEATABLE READ'],
  ] as const)('supports %s', async (isolation, expected) => {
    const { pool, statements } = fakePool();
    await database(pool).db.withTransaction({ isolation }, () => Promise.resolve());
    expect(statements[0]).toBe(expected);
  });

  it('can be read only', async () => {
    const { pool, statements } = fakePool();
    await database(pool).db.withTransaction({ isolation: 'repeatable read', readOnly: true }, () =>
      Promise.resolve(),
    );
    expect(statements[0]).toBe('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  });

  it('refuses an isolation level it does not know, without touching the database', async () => {
    const { pool } = fakePool();
    await expect(
      database(pool).db.withTransaction({ isolation: 'x; DROP TABLE y' as never }, () =>
        Promise.resolve(),
      ),
    ).rejects.toThrow(TypeError);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('rolls back on any error, throws that same error and does not retry it', async () => {
    const { pool, statements, clients } = fakePool();
    const { db, sleeps } = database(pool);
    const failure = pgError('23505', 'duplicate key');
    await expect(
      db.withTransaction({ isolation: 'read committed' }, () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    expect(statements).toEqual(['BEGIN ISOLATION LEVEL READ COMMITTED', 'ROLLBACK']);
    expect(sleeps).toEqual([]);
    expect(clients[0]?.release).toHaveBeenCalledWith(undefined);
  });

  it.each(['40P01', '40001'])(
    'retries SQLSTATE %s on a new connection and then succeeds',
    async (code) => {
      const { pool, statements, clients } = fakePool();
      const { db, sleeps, capture } = database(pool);
      let runs = 0;
      const result = await db.withTransaction({ isolation: 'serializable' }, () => {
        runs += 1;
        return runs < 3 ? Promise.reject(pgError(code)) : Promise.resolve('ok');
      });
      expect(result).toBe('ok');
      expect(runs).toBe(3);
      expect(statements.filter((s) => s === 'ROLLBACK')).toHaveLength(2);
      expect(statements.at(-1)).toBe('COMMIT');
      expect(clients).toHaveLength(3);
      expect(sleeps).toEqual([12, 25]);
      expect(capture.text).toContain('transaction conflict, retrying');
    },
  );

  it('retries a serialization failure that is raised by COMMIT itself', async () => {
    let commits = 0;
    const { pool } = fakePool((text) => {
      if (text === 'COMMIT' && ++commits === 1) throw pgError('40001');
    });
    const { db } = database(pool);
    await expect(
      db.withTransaction({ isolation: 'serializable' }, () => Promise.resolve('done')),
    ).resolves.toBe('done');
    expect(commits).toBe(2);
  });

  it('stops after the attempt limit with a clear error that holds no SQL or values', async () => {
    const { pool } = fakePool();
    const { db, sleeps, capture } = database(pool, 3);
    let runs = 0;
    const secretError = pgError('40P01', `deadlock on INSERT INTO t VALUES ('${FAKE_SECRET}')`);
    const error = await db
      .withTransaction({ isolation: 'read committed' }, () => {
        runs += 1;
        return Promise.reject(secretError);
      })
      .catch((err: unknown) => err);
    expect(runs).toBe(3);
    expect(sleeps).toHaveLength(2);
    expect(error).toBeInstanceOf(TransactionConflictError);
    const conflict = error as TransactionConflictError;
    expect(conflict.message).toBe(
      'Database transaction failed after 3 attempts because of conflicts',
    );
    expect(conflict.sqlState).toBe('40P01');
    expect(conflict.cause).toBeUndefined();
    expect(JSON.stringify(conflict)).not.toContain(FAKE_SECRET);
    expect(capture.text).not.toContain(FAKE_SECRET);
  });

  it('honours a per-call limit, and 1 means never retry', async () => {
    const { pool } = fakePool();
    const { db } = database(pool, 5);
    let runs = 0;
    await expect(
      db.withTransaction({ isolation: 'serializable', maxAttempts: 1 }, () => {
        runs += 1;
        return Promise.reject(pgError('40001'));
      }),
    ).rejects.toBeInstanceOf(TransactionConflictError);
    expect(runs).toBe(1);
  });

  it('caps the attempt limit so that a bad value cannot retry forever', async () => {
    const { pool } = fakePool();
    const { db } = database(pool);
    let runs = 0;
    await expect(
      db.withTransaction({ isolation: 'serializable', maxAttempts: 1_000_000 }, () => {
        runs += 1;
        return Promise.reject(pgError('40001'));
      }),
    ).rejects.toBeInstanceOf(TransactionConflictError);
    expect(runs).toBe(10);
  });

  it('closes a connection whose rollback failed instead of reusing it', async () => {
    const lost = new Error('connection lost');
    const { pool, clients } = fakePool((text) => {
      if (text === 'ROLLBACK') throw lost;
    });
    const failure = new Error('work failed');
    await expect(
      database(pool).db.withTransaction({ isolation: 'read committed' }, () =>
        Promise.reject(failure),
      ),
    ).rejects.toBe(failure);
    expect(clients[0]?.release).toHaveBeenCalledWith(lost);
  });

  it('closes a connection when BEGIN fails', async () => {
    const lost = new Error('connection lost');
    const { pool, clients } = fakePool((text) => {
      if (text.startsWith('BEGIN')) throw lost;
    });
    await expect(
      database(pool).db.withTransaction({ isolation: 'read committed' }, () => Promise.resolve()),
    ).rejects.toBe(lost);
    expect(clients[0]?.release).toHaveBeenCalledWith(lost);
  });
});

describe('Database', () => {
  it('reports ping failure, and ping timeout, as false', async () => {
    vi.useFakeTimers();
    try {
      const { pool } = fakePool();
      const { db } = database(pool);
      expect(await db.ping()).toBe(true);
      pool.query.mockImplementationOnce(() => Promise.reject(new Error('down')));
      expect(await db.ping()).toBe(false);
      pool.query.mockImplementationOnce(() => new Promise(() => undefined));
      const slow = db.ping(100);
      await vi.advanceTimersByTimeAsync(100);
      expect(await slow).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs an idle connection error without crashing and without detail', () => {
    const { pool } = fakePool();
    const { capture } = database(pool);
    const [event, listener] = pool.on.mock.calls[0] as [string, (err: Error) => void];
    expect(event).toBe('error');
    listener(new Error(`postgres://u:${FAKE_SECRET}@h/db terminated`));
    expect(capture.text).toContain('idle database connection failed');
    expect(capture.text).not.toContain(FAKE_SECRET);
  });

  it('closes the pool once', async () => {
    const { pool } = fakePool();
    const { db } = database(pool);
    await db.close();
    await db.close();
    expect(pool.end).toHaveBeenCalledTimes(1);
  });
});

describe('withTransaction: aborted work, bad limits and the budget', () => {
  it('fails when COMMIT answers ROLLBACK because the work swallowed a database error', async () => {
    const { pool } = fakePool((text) =>
      text === 'COMMIT' ? { command: 'ROLLBACK', rows: [] } : undefined,
    );
    const error = await database(pool)
      .db.withTransaction({ isolation: 'read committed' }, () => Promise.resolve('looks fine'))
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(TransactionAbortedError);
    expect((error as Error).message).toContain('rolled back');
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined])(
    'falls back to the configured limit for maxAttempts %s',
    async (value) => {
      const { pool } = fakePool();
      let runs = 0;
      await expect(
        database(pool, 2).db.withTransaction(
          { isolation: 'serializable', ...(value === undefined ? {} : { maxAttempts: value }) },
          () => {
            runs += 1;
            return Promise.reject(pgError('40001'));
          },
        ),
      ).rejects.toBeInstanceOf(TransactionConflictError);
      expect(runs).toBe(2);
    },
  );

  it('rounds a fractional limit down and treats 0 or less as 1', async () => {
    const { pool } = fakePool();
    let runs = 0;
    const run = () =>
      database(pool, 4).db.withTransaction({ isolation: 'serializable', maxAttempts: 0.5 }, () => {
        runs += 1;
        return Promise.reject(pgError('40001'));
      });
    await expect(run()).rejects.toBeInstanceOf(TransactionConflictError);
    expect(runs).toBe(1);
  });

  it('stops retrying when the wall-clock budget would be exceeded', async () => {
    const { pool } = fakePool();
    const { logger } = captureLogger();
    let clock = 0;
    const db = new Database(pool, logger, 10, {
      sleep: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
      random: () => 0.99,
      now: () => clock,
    });
    let runs = 0;
    const error = await db
      .withTransaction({ isolation: 'serializable', budgetMs: 100 }, () => {
        runs += 1;
        clock += 40; // each run takes 40 ms
        return Promise.reject(pgError('40001'));
      })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(TransactionConflictError);
    expect(runs).toBeLessThan(10);
    expect(runs).toBeGreaterThanOrEqual(2);
  });
});

// Type check only: PoolLike must stay a subset of the real pool.
export type _PoolLikeIsSubset = Pool extends PoolLike ? true : never;

describe('withTransaction and Drizzle errors', () => {
  const drizzleFailure = (code: string) =>
    new DrizzleQueryError(
      'insert into customers (email) values ($1)',
      [`person-${FAKE_SECRET}@example.com`],
      Object.assign(new Error('duplicate key'), {
        code,
        constraint: 'customers_email_key',
        table: 'customers',
        detail: `Key (email)=(person-${FAKE_SECRET}@example.com) already exists.`,
      }),
    );

  it('hands on a DatabaseQueryError that holds no SQL, parameter or row value', async () => {
    const { pool } = fakePool();
    const error = await database(pool)
      .db.withTransaction({ isolation: 'read committed' }, () =>
        Promise.reject(drizzleFailure('23505')),
      )
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DatabaseQueryError);
    expect(error).toMatchObject({
      code: '23505',
      constraint: 'customers_email_key',
      table: 'customers',
    });
    expect(JSON.stringify(error)).not.toContain(FAKE_SECRET);
    expect((error as Error).message).toBe('Database query failed (SQLSTATE 23505)');
    expect((error as Error).cause).toBeUndefined();
  });

  it('retries a deadlock that Drizzle wrapped', async () => {
    const { pool } = fakePool();
    let runs = 0;
    const result = await database(pool).db.withTransaction({ isolation: 'serializable' }, () => {
      runs += 1;
      return runs === 1 ? Promise.reject(drizzleFailure('40P01')) : Promise.resolve('ok');
    });
    expect(result).toBe('ok');
    expect(runs).toBe(2);
  });
});

describe('a share of the pool', () => {
  const tx = { isolation: 'read committed' } as const;

  it('holds no more connections than its size, fails a waiter in time and frees on the end', async () => {
    const { pool, clients } = fakePool();
    const { db } = database(pool);
    const held = db.connectionShare(1);
    let end = () => {};
    const first = held(20, () =>
      db.withTransaction(tx, () => new Promise<void>((resolve) => (end = resolve))),
    );
    await vi.waitFor(() => expect(clients).toHaveLength(1));
    await expect(held(20, () => db.withTransaction(tx, () => Promise.resolve()))).rejects.toThrow(
      ConnectionShareBusyError,
    );
    // Work outside the share is not held back.
    await db.withTransaction(tx, () => Promise.resolve());
    expect(clients).toHaveLength(2);
    const waiter = held(5_000, () => db.withTransaction(tx, () => Promise.resolve('served')));
    end();
    await first;
    expect(await waiter).toBe('served');
    expect(await held(20, () => db.withTransaction(tx, () => Promise.resolve('free')))).toBe(
      'free',
    );
  });

  it('refuses at once when as many are waiting as may wait', async () => {
    const { pool } = fakePool();
    const { db } = database(pool);
    const held = db.connectionShare(1, 1);
    let end = () => {};
    let started = false;
    const first = held(5_000, () =>
      db.withTransaction(tx, () => {
        started = true;
        return new Promise<void>((resolve) => (end = resolve));
      }),
    );
    const waiter = held(5_000, () => db.withTransaction(tx, () => Promise.resolve('served')));
    // A wait this long would time the test out, so the refusal is immediate.
    await expect(
      held(60_000, () => db.withTransaction(tx, () => Promise.resolve())),
    ).rejects.toThrow(ConnectionShareBusyError);
    await vi.waitFor(() => expect(started).toBe(true));
    end();
    await first;
    expect(await waiter).toBe('served');
  });

  it('frees its place when the transaction fails', async () => {
    const { pool } = fakePool();
    const { db } = database(pool);
    const held = db.connectionShare(1);
    const failing = () => Promise.reject(new Error('no'));
    await expect(held(20, () => db.withTransaction(tx, failing))).rejects.toThrow('no');
    await held(20, () => db.withTransaction(tx, () => Promise.resolve()));
  });

  it('gives each waiter its own time', async () => {
    vi.useFakeTimers();
    try {
      const { pool } = fakePool();
      const { db } = database(pool);
      const held = db.connectionShare(1);
      void held(10_000, () => db.withTransaction(tx, () => new Promise(() => undefined)));
      const failed: number[] = [];
      for (const waitMs of [500, 2_500]) {
        held(waitMs, () => db.withTransaction(tx, () => Promise.resolve())).catch(() =>
          failed.push(waitMs),
        );
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(failed).toEqual([500]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(failed).toEqual([500, 2_500]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a statement that is never answered', () => {
  const unanswered = () => {
    throw new Error('Query read timeout');
  };
  const run = (
    script: (text: string) => unknown,
    work: (tx: Parameters<Parameters<Database['withTransaction']>[1]>[0]) => Promise<unknown>,
  ) => {
    const fake = fakePool(script);
    const made = database(fake.pool);
    return {
      ...fake,
      ...made,
      done: made.db.withTransaction({ isolation: 'read committed' }, work),
    };
  };
  const select = (tx: { db: { execute: (query: string) => PromiseLike<unknown> } }) =>
    Promise.resolve(tx.db.execute('SELECT 1'));

  it('closes the connection without a ROLLBACK behind it, and does not retry', async () => {
    const t = run(
      (text) => (JSON.stringify(text).includes('SELECT 1') ? unanswered() : undefined),
      select,
    );
    await expect(t.done).rejects.toBeInstanceOf(DatabaseQueryError);
    expect(t.statements).toHaveLength(2);
    expect(t.clients).toHaveLength(1);
    expect(t.clients[0]?.release).toHaveBeenCalledWith(expect.any(Error));
    expect(t.capture.text).toContain('database_query_unanswered');
  });

  it('is never committed, even when the work catches the error', async () => {
    const t = run(
      (text) => (JSON.stringify(text).includes('SELECT 1') ? unanswered() : undefined),
      (tx) => select(tx).catch(() => 'carried on'),
    );
    await expect(t.done).rejects.toThrow('Query read timeout');
    expect(t.statements).not.toContain('COMMIT');
    expect(t.clients[0]?.release).toHaveBeenCalledWith(expect.any(Error));
  });

  it('refuses further statements on that connection without sending them', async () => {
    let second: unknown;
    const t = run(
      (text) => (JSON.stringify(text).includes('SELECT 1') ? unanswered() : undefined),
      async (tx) => {
        await select(tx).catch(() => undefined);
        second = await select(tx).catch((err: unknown) => err);
      },
    );
    await expect(t.done).rejects.toThrow('Query read timeout');
    expect(second).toBeInstanceOf(Error);
    expect(t.statements).toHaveLength(2);
  });

  it('is logged for a plain query on the pool too', async () => {
    const { pool } = fakePool();
    const { db, capture } = database(pool);
    pool.query.mockImplementationOnce(() => Promise.reject(new Error('Query read timeout')));
    await expect(queryableOf(db).query('SELECT 1')).rejects.toThrow('Query read timeout');
    expect(capture.text).toContain('database_query_unanswered');
  });

  it('closes the connection when the COMMIT is the one not answered', async () => {
    const t = run(
      (text) => (text === 'COMMIT' ? unanswered() : undefined),
      () => Promise.resolve(),
    );
    await expect(t.done).rejects.toThrow('Query read timeout');
    expect(t.statements.at(-1)).toBe('COMMIT');
    expect(t.clients[0]?.release).toHaveBeenCalledWith(expect.any(Error));
  });
});
