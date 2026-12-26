import { randomBytes, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWorker } from '../../src/bootstrap/run.js';
import { loadConfig } from '../../src/common/config/config.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { Database } from '../../src/db/database.js';
import { RetentionPurger, retentionJobs, type PurgeAlert } from '../../src/retention/index.js';
import { captureLogger, validEnv } from '../helpers.js';
import { Sandbox, rowsOf } from './sandbox.js';

/** P1-36, the worker's scheduled purges against real PostgreSQL, as the application role. */

let sandbox: Sandbox;
let database: Database;
let operatorId: string;
const argon = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';
const hex = () => randomBytes(32).toString('hex');

const asApp = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.appUrl(), work);
const asSuper = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.superUrl(), work);

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  operatorId = randomUUID();
  await asApp((c) =>
    c.query(
      `INSERT INTO operators (id, username, display_name, password_hash) VALUES ($1, 'purge', 'Purge', $2)`,
      [operatorId, argon],
    ),
  );
  database = Database.fromConfig(
    loadConfig({ ...validEnv, DATABASE_URL: sandbox.appUrl() }),
    captureLogger().logger,
  );
});
beforeEach(async () => {
  await asSuper(async (c) => {
    await c.query('DELETE FROM operator_sessions');
    await c.query('DELETE FROM idempotency_keys');
    await c.query('DELETE FROM login_attempts');
  });
});
afterAll(async () => {
  await database.close();
  await sandbox.destroy();
});

const idempotencyKey = (key: string, age: string) =>
  asApp((c) =>
    c.query(
      `INSERT INTO idempotency_keys (scope, key, request_hash, response_status, response_body, created_at)
       VALUES ('test', $1, $2, 204, 'null'::jsonb, now() - $3::interval)`,
      [key, hex(), age],
    ),
  );
const loginAttempt = (age: string) =>
  asApp((c) =>
    c.query(
      `INSERT INTO login_attempts (identifier_hash, ip, succeeded, attempted_at)
       VALUES ($1, '127.0.0.1', false, now() - $2::interval)`,
      [hex(), age],
    ),
  );
/** A session that ended `age` ago, with one retired token. */
async function endedSession(age: string): Promise<string> {
  const id = randomUUID();
  await asApp(async (c) => {
    await c.query(
      `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at, last_used_at,
         expires_at, absolute_expires_at)
       VALUES ($1, $2, 'manager_web', $3, now() - interval '200 days', now() - interval '200 days',
         now() - $4::interval, now() + interval '30 days')`,
      [id, operatorId, hex(), age],
    );
    await c.query(`UPDATE operator_sessions SET refresh_token_hash = $2 WHERE id = $1`, [
      id,
      hex(),
    ]);
  });
  return id;
}

const count = (table: string) =>
  asSuper(async (c) => Number((await rowsOf(c, `SELECT count(*)::int AS n FROM ${table}`))[0]?.n));

function setUp(options: Parameters<typeof retentionJobs>[2] = {}) {
  const { logger, capture } = captureLogger();
  const alerts: PurgeAlert[] = [];
  const jobs = retentionJobs(database, logger, options);
  const purger = new RetentionPurger(jobs, logger, { onAlert: (a) => alerts.push(a) });
  return { purger, alerts, capture, jobs };
}

const seen = (alerts: PurgeAlert[]) => alerts.map((a) => `${a.event}:${a.job}`);

describe('scheduled purges', () => {
  it('removes rows past retention and keeps newer ones, for all three, also when run twice', async () => {
    // Long overdue, as after downtime.
    await idempotencyKey('old', '30 days');
    await idempotencyKey('just-old', '25 hours');
    await idempotencyKey('new', '23 hours');
    await loginAttempt('200 days');
    await loginAttempt('91 days');
    await loginAttempt('89 days');
    await endedSession('150 days');
    await endedSession('91 days');
    const kept = await endedSession('89 days');

    const { purger, alerts } = setUp();
    await purger.runOnce();
    await purger.runOnce();

    const keys = await asSuper((c) => rowsOf(c, 'SELECT key FROM idempotency_keys'));
    expect(keys).toEqual([{ key: 'new' }]);
    expect(await count('login_attempts')).toBe(1);
    const sessions = await asSuper((c) => rowsOf(c, 'SELECT id FROM operator_sessions'));
    expect(sessions).toEqual([{ id: kept }]);
    expect(await count('operator_session_retired_tokens')).toBe(1);
    expect(alerts).toEqual([]);
  });

  it('two workers at once leave the same result', async () => {
    await idempotencyKey('old', '25 hours');
    await loginAttempt('91 days');
    await endedSession('91 days');
    const first = setUp();
    const second = setUp();
    await Promise.all([first.purger.runOnce(), second.purger.runOnce()]);
    expect(await count('idempotency_keys')).toBe(0);
    expect(await count('login_attempts')).toBe(0);
    expect(await count('operator_sessions')).toBe(0);
    expect([...first.alerts, ...second.alerts].filter((a) => a.event === 'purge_failed')).toEqual(
      [],
    );
  });

  it('repeats the session purge in batches, up to the cap of one run', async () => {
    for (let i = 0; i < 3; i++) await endedSession('91 days');
    await asSuper((c) =>
      c.query(
        `INSERT INTO operator_session_retired_tokens (token_hash, session_id, retired_at)
         SELECT encode(sha256(convert_to(s.id::text || g::text, 'UTF8')), 'hex'), s.id, now() - interval '150 days'
         FROM operator_sessions s, generate_series(1, 90) g`,
      ),
    );
    const capped = setUp({ sessionBatchLimit: 100, sessionMaxBatches: 1 });
    await capped.purger.runOnce();
    expect(await count('operator_session_retired_tokens')).toBe(173);
    const { purger } = setUp({ sessionBatchLimit: 100 });
    await purger.runOnce();
    expect(await count('operator_session_retired_tokens')).toBe(0);
    expect(await count('operator_sessions')).toBe(0);
  });

  it('a failing purge alerts, does not stop the others, and old rows alert after a restart', async () => {
    await idempotencyKey('overdue', '50 hours');
    await loginAttempt('92 days');
    await endedSession('92 days');
    await asSuper((c) =>
      c.query(`REVOKE EXECUTE ON FUNCTION purge_login_attempts(interval) FROM ${sandbox.appRole}`),
    );
    try {
      // A new process each time: nothing is remembered, the age of the data is what alerts.
      for (let restart = 0; restart < 2; restart++) {
        const { purger, alerts, capture } = setUp();
        await purger.runOnce();
        expect(seen(alerts)).toEqual([
          'purge_failed:login_attempts',
          'purge_overdue:login_attempts',
        ]);
        expect(alerts[0]).toMatchObject({ error: 'DatabaseQueryError:42501' });
        expect(capture.text).not.toContain('127.0.0.1');
      }
    } finally {
      await asSuper((c) =>
        c.query(`GRANT EXECUTE ON FUNCTION purge_login_attempts(interval) TO ${sandbox.appRole}`),
      );
    }
    expect(await count('idempotency_keys')).toBe(0);
    expect(await count('operator_sessions')).toBe(0);
    expect(await count('login_attempts')).toBe(1);
  });

  it('a purge that succeeds but leaves overdue rows alerts', async () => {
    const id = await endedSession('93 days');
    const holder = await sandbox.connect(sandbox.superUrl());
    try {
      // The purge skips a locked session and reports success.
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM operator_sessions WHERE id = $1 FOR UPDATE', [id]);
      const { purger, alerts } = setUp();
      await purger.runOnce();
      expect(seen(alerts)).toEqual(['purge_overdue:session_history']);
    } finally {
      await holder.end();
    }
  });

  it.each([
    ['idempotency_keys', '48 hours', '50 hours'],
    ['login_attempts', '91 days', '91 days 2 hours'],
    ['session_history', '91 days', '91 days 2 hours'],
  ])('%s is overdue 25 hours after its retention, not before', async (name, inside, outside) => {
    const plant = (age: string) =>
      name === 'idempotency_keys'
        ? idempotencyKey(age, age)
        : name === 'login_attempts'
          ? loginAttempt(age)
          : endedSession(age);
    const job = setUp().jobs.find((j) => j.name === name);
    await plant(inside);
    expect(await job?.hasOverdueRows(25)).toBe(false);
    await plant(outside);
    expect(await job?.hasOverdueRows(25)).toBe(true);
  });

  it('the worker purges at start-up and finishes the purges before the database closes', async () => {
    await idempotencyKey('old', '25 hours');
    await loginAttempt('91 days');
    await endedSession('91 days');
    const order: string[] = [];
    // Kept before the spy, so that the pool is still closed.
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its own `this` below
    const realClose = Database.prototype.close;
    const stop = vi.spyOn(RetentionPurger.prototype, 'stop');
    const close = vi.spyOn(Database.prototype, 'close');
    const proc = { on: () => undefined, exit: () => undefined };
    const env = { ...validEnv, DATABASE_URL: sandbox.appUrl(), LOG_LEVEL: 'silent' };
    const worker = await runWorker({ env, proc, withDatabase: true });
    try {
      await vi.waitFor(
        async () => {
          expect(await count('idempotency_keys')).toBe(0);
          expect(await count('login_attempts')).toBe(0);
          expect(await count('operator_sessions')).toBe(0);
        },
        { timeout: 10_000, interval: 100 },
      );
      stop.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        order.push('purges stopped');
      });
      close.mockImplementation(function (this: Database) {
        order.push('database closing');
        return realClose.call(this);
      });
      await worker?.app.close();
      expect(order).toEqual(['purges stopped', 'database closing']);
    } finally {
      stop.mockRestore();
      close.mockRestore();
    }
  });
});
