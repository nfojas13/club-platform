import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/common/config/config.js';
import { Database, queryableOf, type Transaction } from '../../src/db/database.js';
import { TransactionAbortedError, TransactionConflictError } from '../../src/db/errors.js';
import { captureLogger, validEnv } from '../helpers.js';
import { Sandbox } from './sandbox.js';

let sandbox: Sandbox;
const opened: Database[] = [];

beforeAll(async () => {
  sandbox = await Sandbox.create();
  const dir = await sandbox.migrationsDir({
    '0001_accounts.sql': `CREATE TABLE accounts (id int PRIMARY KEY, balance int NOT NULL);
INSERT INTO accounts VALUES (1, 100), (2, 100);
GRANT UPDATE, DELETE ON accounts TO ${sandbox.appRole};`,
  });
  await sandbox.migrate(dir);
});
afterEach(async () => {
  await Promise.all(opened.splice(0).map((db) => db.close()));
});
afterAll(async () => {
  await sandbox.destroy();
});

function open(env: Record<string, string> = {}) {
  const { logger, capture } = captureLogger();
  const config = loadConfig({ ...validEnv, DATABASE_URL: sandbox.appUrl(), ...env });
  const db = Database.fromConfig(config, logger);
  opened.push(db);
  return { db, capture };
}

const balance = async (db: Database, id: number) =>
  Number(
    (
      (await queryableOf(db).query('SELECT balance FROM accounts WHERE id = $1', [id])).rows[0] as {
        balance: number;
      }
    ).balance,
  );

/** Lets every caller wait until `parties` callers have arrived. */
function rendezvous(parties: number) {
  let arrived = 0;
  let release: () => void = () => undefined;
  const open = new Promise<void>((resolve) => (release = resolve));
  return async () => {
    if (++arrived >= parties) release();
    await open;
  };
}

describe('Database against real PostgreSQL', () => {
  it('commits what the work wrote and returns its result', async () => {
    const { db } = open();
    const result = await db.withTransaction({ isolation: 'read committed' }, async (tx) => {
      await tx.db.execute(sql`UPDATE accounts SET balance = balance + 5 WHERE id = 1`);
      return 'done';
    });
    expect(result).toBe('done');
    expect(await balance(db, 1)).toBe(105);
    await db.withTransaction({ isolation: 'read committed' }, (tx) =>
      tx.db.execute(sql`UPDATE accounts SET balance = 100 WHERE id = 1`),
    );
  });

  it('rolls back everything on an error and throws that error', async () => {
    const { db } = open();
    const failure = new Error('stop');
    await expect(
      db.withTransaction({ isolation: 'read committed' }, async (tx) => {
        await tx.db.execute(sql`UPDATE accounts SET balance = 0 WHERE id = 2`);
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await balance(db, 2)).toBe(100);
  });

  it('uses the isolation level that was asked for, and UTC', async () => {
    const { db } = open();
    for (const level of ['read committed', 'repeatable read', 'serializable'] as const) {
      const shown = await db.withTransaction({ isolation: level }, async (tx) => {
        const r = await tx.db.execute(
          sql`SELECT current_setting('transaction_isolation') AS level, current_setting('TimeZone') AS zone`,
        );
        return r.rows[0];
      });
      expect(shown).toEqual({ level, zone: 'UTC' });
    }
  });

  it('refuses writes in a read-only transaction, without retrying', async () => {
    const { db } = open();
    let runs = 0;
    const state = await db
      .withTransaction({ isolation: 'repeatable read', readOnly: true }, async (tx) => {
        runs += 1;
        await tx.db.execute(sql`UPDATE accounts SET balance = 1`);
      })
      .catch((e: { code?: string }) => e.code);
    expect(state).toBe('25006');
    expect(runs).toBe(1);
  });

  it('does not retry a unique violation', async () => {
    const { db } = open();
    let runs = 0;
    const state = await db
      .withTransaction({ isolation: 'serializable' }, async (tx) => {
        runs += 1;
        await tx.db.execute(sql`INSERT INTO accounts VALUES (1, 0)`);
      })
      .catch((e: { code?: string }) => e.code);
    expect(state).toBe('23505');
    expect(runs).toBe(1);
  });

  /** Two transactions lock the same two rows in opposite order: PostgreSQL ends one with 40P01. */
  function deadlockPair(db: Database, maxAttempts: number) {
    const bothHoldFirstLock = rendezvous(2);
    const attempts = { a: 0, b: 0 };
    const lock = (tx: Transaction, id: number) =>
      tx.db.execute(sql`SELECT id FROM accounts WHERE id = ${id} FOR UPDATE`);
    const run = (name: 'a' | 'b', first: number, second: number) =>
      db.withTransaction({ isolation: 'read committed', maxAttempts }, async (tx) => {
        attempts[name] += 1;
        await lock(tx, first);
        // Only the first run waits for the other one; a retry then finds the rows free.
        if (attempts[name] === 1) await bothHoldFirstLock();
        await lock(tx, second);
        return name;
      });
    return { attempts, results: Promise.allSettled([run('a', 1, 2), run('b', 2, 1)]) };
  }

  it('recovers from a real deadlock by running the loser again', async () => {
    const { db, capture } = open();
    const { attempts, results } = deadlockPair(db, 4);
    const [a, b] = await results;
    expect(a).toMatchObject({ status: 'fulfilled', value: 'a' });
    expect(b).toMatchObject({ status: 'fulfilled', value: 'b' });
    // Exactly one of them was the victim and ran twice.
    expect(attempts.a + attempts.b).toBe(3);
    expect(capture.text).toContain('"sqlState":"40P01"');
    expect(capture.text).toContain('transaction conflict, retrying');
  });

  it('gives up on a real deadlock when no retry is allowed, with the clear error', async () => {
    const { db, capture } = open();
    const [a, b] = await deadlockPair(db, 1).results;
    const outcomes = [a, b];
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    const failed = outcomes.find((o) => o.status === 'rejected');
    const reason = (failed as PromiseRejectedResult).reason as TransactionConflictError;
    expect(reason).toBeInstanceOf(TransactionConflictError);
    expect(reason.message).toBe(
      'Database transaction failed after 1 attempts because of conflicts',
    );
    expect(reason.sqlState).toBe('40P01');
    expect(JSON.stringify(reason)).not.toContain('accounts');
    expect(capture.text).toContain('giving up');
  });

  it('recovers from a real serialization failure (write skew under SERIALIZABLE)', async () => {
    const { db, capture } = open();
    const bothHaveRead = rendezvous(2);
    const attempts = { a: 0, b: 0 };
    // Each reads the row the other one writes, so neither can come first in any serial order.
    const run = (name: 'a' | 'b', reads: number, writes: number) =>
      db.withTransaction({ isolation: 'serializable', maxAttempts: 5 }, async (tx) => {
        attempts[name] += 1;
        await tx.db.execute(sql`SELECT balance FROM accounts WHERE id = ${reads}`);
        if (attempts[name] === 1) await bothHaveRead();
        await tx.db.execute(sql`UPDATE accounts SET balance = balance + 1 WHERE id = ${writes}`);
      });
    await Promise.all([run('a', 2, 1), run('b', 1, 2)]);
    expect(attempts.a + attempts.b).toBe(3);
    expect(capture.text).toContain('"sqlState":"40001"');
    // Both increments happened, once each.
    expect(await balance(db, 1)).toBe(101);
    expect(await balance(db, 2)).toBe(101);
    await db.withTransaction({ isolation: 'read committed' }, (tx) =>
      tx.db.execute(sql`UPDATE accounts SET balance = 100`),
    );
  });

  it('ends a statement that runs longer than the statement timeout, and the pool stays usable', async () => {
    const { db } = open({ DB_STATEMENT_TIMEOUT_MS: '300' });
    const state = await db
      .withTransaction({ isolation: 'read committed' }, (tx) =>
        tx.db.execute(sql`SELECT pg_sleep(3)`),
      )
      .catch((e: { code?: string }) => e.code);
    expect(state).toBe('57014');
    expect(await db.ping()).toBe(true);
  });

  it('does not wait forever for a connection when the pool is used up', async () => {
    const { db } = open({ DB_POOL_MAX: '1', DB_CONNECT_TIMEOUT_MS: '300' });
    const hold = rendezvous(2);
    const holder = db.withTransaction({ isolation: 'read committed' }, async () => {
      await hold();
    });
    const started = Date.now();
    const error = await db
      .withTransaction({ isolation: 'read committed' }, () => Promise.resolve())
      .catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(5000);
    await hold();
    await holder;
  });

  it('fails, and saves nothing, when the work swallows a database error and returns', async () => {
    const { db } = open();
    const error = await db
      .withTransaction({ isolation: 'read committed' }, async (tx) => {
        await tx.db.execute(sql`INSERT INTO accounts VALUES (99, 1)`);
        try {
          await tx.db.execute(sql`INSERT INTO accounts VALUES (1, 1)`); // duplicate key
        } catch {
          // ignored on purpose: the transaction is now aborted
        }
        return 'looks fine';
      })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(TransactionAbortedError);
    const rows = await queryableOf(db).query('SELECT id FROM accounts WHERE id = 99');
    expect(rows.rows).toEqual([]);
  });

  it('PostgreSQL ends a transaction that sits idle too long, and the pool recovers', async () => {
    const { db } = open({ DB_IDLE_IN_TX_TIMEOUT_MS: '1000' });
    const error = await db
      .withTransaction({ isolation: 'read committed' }, async (tx) => {
        await tx.db.execute(sql`SELECT 1`);
        await new Promise((resolve) => setTimeout(resolve, 2000));
        await tx.db.execute(sql`SELECT 2`);
      })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    await expect(
      db.withTransaction({ isolation: 'read committed' }, (tx) =>
        tx.db.execute(sql`SELECT 3 AS n`),
      ),
    ).resolves.toBeDefined();
    expect(await db.ping()).toBe(true);
  });

  it('gives up on a lock after the lock timeout instead of waiting', async () => {
    const { db } = open({ DB_LOCK_TIMEOUT_MS: '300' });
    const holder = await sandbox.connect(sandbox.migratorUrl());
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE accounts IN ACCESS EXCLUSIVE MODE');
    const started = Date.now();
    try {
      const error = await db
        .withTransaction({ isolation: 'read committed' }, (tx) =>
          tx.db.execute(sql`SELECT * FROM accounts FOR UPDATE`),
        )
        .catch((err: unknown) => err);
      expect(error).toMatchObject({ code: '55P03' });
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await holder.end();
    }
  });

  it('answers the readiness ping, and closes every connection on close()', async () => {
    const { db } = open();
    expect(await db.ping()).toBe(true);
    expect(await sandbox.connections(sandbox.appRole)).toBeGreaterThan(0);
    await db.close();
    expect(await sandbox.connections(sandbox.appRole)).toBe(0);
    expect(await db.ping()).toBe(false);
  });

  it('never writes the password or the connection string to the log', async () => {
    const { db, capture } = open();
    await db.withTransaction({ isolation: 'read committed' }, () => Promise.resolve());
    await db
      .withTransaction({ isolation: 'read committed' }, (tx) => tx.db.execute(sql`SELECT 1/0`))
      .catch(() => undefined);
    await deadlockPair(db, 4).results;
    expect(capture.text).not.toContain(sandbox.appPassword);
    expect(capture.text).not.toContain('postgres://');
  });
});
