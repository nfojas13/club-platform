import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiApp, runWorker } from '../../src/bootstrap/run.js';
import { loadConfig } from '../../src/common/config/config.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { Database } from '../../src/db/database.js';
import { DatabaseModule } from '../../src/db/index.js';
import { AuditModule } from '../../src/modules/audit/index.js';
import {
  AccessTokenPrincipalSource,
  AuthModule,
  PasswordHasher,
  loadAuthConfig,
} from '../../src/modules/auth/index.js';
import { RetentionPurger, retentionJobs, type PurgeAlert } from '../../src/retention/index.js';
import { addressOf, captureLogger, validEnv } from '../helpers.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

/**
 * P1-36 acceptance (docs/PLAN.md), from the criteria and the retention rules: idempotency keys
 * 24 hours, login attempts 90 days, ended sessions and their retired tokens 90 days after the end
 * (the earlier of expiry and revocation); live sessions are never touched.
 */

const serverDir = fileURLToPath(new URL('../../', import.meta.url));
const HOUR = 60 * 60 * 1000;
const ORIGIN = 'https://manager.example.com';
const PASSWORD = 'correct horse battery staple';
const web = { origin: ORIGIN, 'x-requested-with': 'club-web' };
const hex = () => randomBytes(32).toString('hex');

let sandbox: Sandbox;
let database: Database;
let app: INestApplication;
let base: string;
let hasher: PasswordHasher;

const asApp = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.appUrl(), work);
const asSuper = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.superUrl(), work);
const rows = (text: string, values: unknown[] = []) => asSuper((c) => rowsOf(c, text, values));

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  await rows(`INSERT INTO organization (id, name) VALUES ($1, 'Pixel Arena')`, [randomUUID()]);
  database = Database.fromConfig(
    loadConfig({ ...validEnv, DATABASE_URL: sandbox.appUrl() }),
    captureLogger().logger,
  );
  const config = loadConfig({
    ...validEnv,
    DATABASE_URL: sandbox.appUrl(),
    NODE_ENV: 'test',
    IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
  });
  app = await createApiApp(
    config,
    captureLogger().logger,
    [
      DatabaseModule.register(),
      AuditModule.register(),
      AuthModule.register({
        config: loadAuthConfig({
          AUTH_JWT_SIGNING_KEY: 'Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa',
          AUTH_IDENTIFIER_HMAC_KEY: 'Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb',
          AUTH_ARGON2_MEMORY_KIB: '19456',
          AUTH_ARGON2_TIME_COST: '2',
          AUTH_ALLOWED_ORIGINS: ORIGIN,
          AUTH_REFRESH_MIN_ROTATION_SECONDS: '0',
          // A replaced token is reuse at once.
          AUTH_REFRESH_GRACE_WEB_SECONDS: '0',
        }),
      }),
    ],
    { principalSource: AccessTokenPrincipalSource },
  );
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${addressOf(app).port}/api/v1`;
  hasher = app.get(PasswordHasher);
});
beforeEach(async () => {
  await rows('DELETE FROM operator_sessions');
  await rows('DELETE FROM idempotency_keys');
  await rows('DELETE FROM login_attempts');
});
afterAll(async () => {
  await app?.close();
  await database?.close();
  await sandbox?.destroy();
});

// ---------------------------------------------------------------------------------------------
// Data

async function seedOperator(): Promise<{ id: string; username: string }> {
  const id = randomUUID();
  const username = `u${id.replaceAll('-', '').slice(-10)}`;
  const hash = await hasher.hash(PASSWORD);
  await rows(
    `INSERT INTO operators (id, username, display_name, password_hash) VALUES ($1, $2, $2, $3)`,
    [id, username, hash],
  );
  await rows(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
     SELECT uuidv7(), $1, id, NULL FROM permission_sets WHERE system_key = 'owner'`,
    [id],
  );
  return { id, username };
}

/** An idempotency key created `age` ago. */
async function key(name: string, age: string): Promise<void> {
  await asApp((c) =>
    c.query(
      `INSERT INTO idempotency_keys (scope, key, request_hash, response_status, response_body, created_at)
       VALUES ('test', $1, $2, 204, 'null'::jsonb, now() - $3::interval)`,
      [name, hex(), age],
    ),
  );
}
/** A login attempt made `age` ago; the address names the row. */
async function attempt(ip: string, age: string): Promise<void> {
  await asApp((c) =>
    c.query(
      `INSERT INTO login_attempts (identifier_hash, ip, succeeded, attempted_at)
       VALUES ($1, $2, false, now() - $3::interval)`,
      [hex(), ip, age],
    ),
  );
}

/**
 * A session with `rotations` retired tokens. `expired` and `revoked` are how long ago it happened;
 * a negative interval is in the future.
 */
async function sessionOf(
  operatorId: string,
  expired: string,
  revoked?: string,
  rotations = 1,
): Promise<string> {
  const id = randomUUID();
  await asApp(async (c) => {
    await c.query(
      `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at, last_used_at,
         expires_at, absolute_expires_at)
       VALUES ($1, $2, 'manager_web', $3, now() - interval '300 days', now() - interval '300 days',
         now() - $4::interval, now() + interval '30 days')`,
      [id, operatorId, hex(), expired],
    );
    for (let i = 0; i < rotations; i++) {
      await c.query(`UPDATE operator_sessions SET refresh_token_hash = $2 WHERE id = $1`, [
        id,
        hex(),
      ]);
    }
    if (revoked !== undefined) {
      await c.query(
        `UPDATE operator_sessions SET revoked_at = now() - $2::interval, revoked_reason = 'signed_out'
         WHERE id = $1`,
        [id, revoked],
      );
    }
  });
  return id;
}

const keys = async () =>
  (await rows('SELECT key FROM idempotency_keys ORDER BY key')).map((r) => String(r.key));
const attempts = async () =>
  (await rows('SELECT host(ip) AS ip FROM login_attempts ORDER BY ip')).map((r) => String(r.ip));
const sessionIds = async () =>
  (await rows('SELECT id FROM operator_sessions')).map((r) => String(r.id)).sort();
const tokenCount = async (sessionId: string) =>
  Number(
    (
      await rows(
        'SELECT count(*)::int AS n FROM operator_session_retired_tokens WHERE session_id = $1',
        [sessionId],
      )
    )[0]?.n,
  );

/** One old and one recent row of every kind, and a live session with an old retired token. */
async function oldAndNew() {
  const { id: operatorId } = await seedOperator();
  await key('old', '25 hours');
  await key('new', '23 hours');
  await attempt('10.0.0.1', '91 days');
  await attempt('10.0.0.2', '89 days');
  const ended = await sessionOf(operatorId, '91 days', undefined, 3);
  const recent = await sessionOf(operatorId, '89 days');
  const live = await sessionOf(operatorId, '-1 day', undefined, 2);
  return { operatorId, ended, recent, live };
}

async function expectOnlyNew(seeded: { ended: string; recent: string; live: string }) {
  expect(await keys()).toEqual(['new']);
  expect(await attempts()).toEqual(['10.0.0.2']);
  expect(await sessionIds()).toEqual([seeded.recent, seeded.live].sort());
  expect(await tokenCount(seeded.ended)).toBe(0);
  expect(await tokenCount(seeded.recent)).toBe(1);
  expect(await tokenCount(seeded.live)).toBe(2);
}

function purger(now?: () => number) {
  const { logger, capture } = captureLogger();
  const alerts: PurgeAlert[] = [];
  const instance = new RetentionPurger(retentionJobs(database, logger), logger, {
    onAlert: (a) => alerts.push(a),
    ...(now === undefined ? {} : { now }),
  });
  return { purger: instance, alerts, capture };
}

const named = (alerts: PurgeAlert[]) => alerts.map((a) => `${a.event}:${a.job}`).sort();

const FUNCTIONS = {
  idempotency_keys: 'purge_idempotency_keys(interval)',
  login_attempts: 'purge_login_attempts(interval)',
  session_history: 'purge_session_history(interval, integer)',
} as const;
type JobName = keyof typeof FUNCTIONS;

/** The purge of one job fails: the application role may not run its function. */
async function breakPurge(job: JobName): Promise<() => Promise<unknown>> {
  await rows(`REVOKE EXECUTE ON FUNCTION ${FUNCTIONS[job]} FROM ${sandbox.appRole}`);
  return () => rows(`GRANT EXECUTE ON FUNCTION ${FUNCTIONS[job]} TO ${sandbox.appRole}`);
}

// ---------------------------------------------------------------------------------------------

describe('P1-36 retention periods', () => {
  it('idempotency keys are kept for 24 hours and removed after', async () => {
    await key('a-just-past', '24 hours 1 minute');
    await key('b-just-inside', '23 hours 59 minutes');
    await key('c-fresh', '0 seconds');
    const run = purger();
    await run.purger.runOnce();
    expect(await keys()).toEqual(['b-just-inside', 'c-fresh']);
    expect(run.alerts).toEqual([]);
  });

  it('login attempts are kept for 90 days and removed after', async () => {
    await attempt('10.0.0.1', '90 days 1 minute');
    await attempt('10.0.0.2', '89 days 23 hours 59 minutes');
    await attempt('10.0.0.3', '0 seconds');
    const run = purger();
    await run.purger.runOnce();
    expect(await attempts()).toEqual(['10.0.0.2', '10.0.0.3']);
    expect(run.alerts).toEqual([]);
  });

  it('sessions are kept for 90 days from the earlier of expiry and revocation', async () => {
    const { id } = await seedOperator();
    const past = '90 days 1 minute';
    const inside = '89 days 23 hours 59 minutes';
    const gone = [
      await sessionOf(id, past),
      await sessionOf(id, '-10 days', past),
      // Expired long ago, revoked yesterday: it ended when it expired.
      await sessionOf(id, past, '1 day'),
      // Revoked long ago, would have expired recently: it ended when it was revoked.
      await sessionOf(id, '1 day', past),
    ];
    const kept = [
      await sessionOf(id, inside),
      await sessionOf(id, '-10 days', inside),
      await sessionOf(id, inside, '1 day'),
      await sessionOf(id, '-1 minute'),
    ];
    const run = purger();
    await run.purger.runOnce();
    expect(await sessionIds()).toEqual([...kept].sort());
    for (const session of gone) expect(await tokenCount(session)).toBe(0);
    for (const session of kept) expect(await tokenCount(session)).toBe(1);
    expect(run.alerts).toEqual([]);
  });

  it('the application role cannot delete what the purges delete, nor age a session by its expiry', async () => {
    const seeded = await oldAndNew();
    for (const table of [
      'idempotency_keys',
      'login_attempts',
      'operator_sessions',
      'operator_session_retired_tokens',
    ]) {
      expect(await asApp((c) => sqlStateOfFailure(c.query(`DELETE FROM ${table}`)))).toBe('42501');
    }
    const backdated = await asApp((c) =>
      sqlStateOfFailure(
        c.query(
          `UPDATE operator_sessions SET expires_at = now() - interval '200 days' WHERE id = $1`,
          [seeded.live],
        ),
      ),
    );
    expect(backdated).toBeDefined();
  });
});

// ---------------------------------------------------------------------------------------------

describe('P1-36 alerts', () => {
  it.each(Object.keys(FUNCTIONS) as JobName[])(
    'a failing %s purge alerts at once, the other two still run, and it recovers',
    async (broken) => {
      // Past retention by a little: not yet 25 hours overdue.
      const { id } = await seedOperator();
      await key('old', '25 hours');
      await attempt('10.0.0.1', '90 days 1 hour');
      await sessionOf(id, '90 days 1 hour');
      const left = async () => ({
        idempotency_keys: (await keys()).length,
        login_attempts: (await attempts()).length,
        session_history: (await sessionIds()).length,
      });
      const run = purger();
      const mend = await breakPurge(broken);
      try {
        await run.purger.runOnce();
        expect(named(run.alerts)).toEqual([`purge_failed:${broken}`]);
        expect(await left()).toEqual({
          idempotency_keys: 0,
          login_attempts: 0,
          session_history: 0,
          [broken]: 1,
        });
        expect(run.capture.lines).toContainEqual(
          expect.objectContaining({ level: 'error', event: 'purge_failed', job: broken }),
        );
      } finally {
        await mend();
      }
      run.alerts.length = 0;
      await run.purger.runOnce();
      expect(run.alerts).toEqual([]);
      expect((await left())[broken]).toBe(0);
    },
  );

  it('a purge that has not succeeded for 25 hours raises a stale alert, not before', async () => {
    let now = 0;
    const run = purger(() => now);
    const mend = await breakPurge('login_attempts');
    try {
      now = 25 * HOUR - 1;
      await run.purger.runOnce();
      expect(named(run.alerts)).toEqual(['purge_failed:login_attempts']);
      run.alerts.length = 0;
      now = 25 * HOUR;
      await run.purger.runOnce();
      expect(named(run.alerts)).toEqual([
        'purge_failed:login_attempts',
        'purge_stale:login_attempts',
      ]);
    } finally {
      await mend();
    }
  });

  it('a purge that hangs for 25 hours raises a stale alert for itself and those waiting behind it', async () => {
    let now = 0;
    const slow = Database.fromConfig(
      loadConfig({
        ...validEnv,
        DATABASE_URL: sandbox.appUrl(),
        DB_LOCK_TIMEOUT_MS: '60000',
        DB_STATEMENT_TIMEOUT_MS: '60000',
      }),
      captureLogger().logger,
    );
    const { logger } = captureLogger();
    const alerts: PurgeAlert[] = [];
    const instance = new RetentionPurger(retentionJobs(slow, logger), logger, {
      onAlert: (a) => alerts.push(a),
      now: () => now,
    });
    const holder = await sandbox.connect(sandbox.superUrl());
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE idempotency_keys IN ACCESS EXCLUSIVE MODE');
      const first = instance.runOnce();
      now = 26 * HOUR;
      const second = instance.runOnce();
      expect(named(alerts)).toEqual([
        'purge_stale:idempotency_keys',
        'purge_stale:login_attempts',
        'purge_stale:session_history',
      ]);
      await holder.query('ROLLBACK');
      await Promise.all([first, second]);
    } finally {
      await holder.end();
      await slow.close();
    }
  });

  it('a purge that times out on a locked table alerts and the others still run', async () => {
    const { id } = await seedOperator();
    await key('old', '25 hours');
    await attempt('10.0.0.1', '91 days');
    await sessionOf(id, '91 days');
    const quick = Database.fromConfig(
      loadConfig({ ...validEnv, DATABASE_URL: sandbox.appUrl(), DB_LOCK_TIMEOUT_MS: '300' }),
      captureLogger().logger,
    );
    const { logger } = captureLogger();
    const alerts: PurgeAlert[] = [];
    const holder = await sandbox.connect(sandbox.superUrl());
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE idempotency_keys IN ACCESS EXCLUSIVE MODE');
      await new RetentionPurger(retentionJobs(quick, logger), logger, {
        onAlert: (a) => alerts.push(a),
      }).runOnce();
      expect(named(alerts)).toEqual([
        'purge_check_failed:idempotency_keys',
        'purge_failed:idempotency_keys',
      ]);
      expect(await attempts()).toEqual([]);
      expect(await sessionIds()).toEqual([]);
    } finally {
      await holder.end();
      await quick.close();
    }
    expect(await keys()).toEqual(['old']);
  });
});

// ---------------------------------------------------------------------------------------------

const workerEnv = (extra: Record<string, string> = {}) => ({
  ...validEnv,
  DATABASE_URL: sandbox.appUrl(),
  LOG_LEVEL: 'silent',
  ...extra,
});

function fakeProc() {
  const listeners = new Map<string, () => void>();
  let exited: (code: number) => void = () => undefined;
  const exitCode = new Promise<number>((resolve) => {
    exited = resolve;
  });
  return {
    exitCode,
    signal: (name: NodeJS.Signals) => listeners.get(name)?.(),
    proc: {
      on: (name: NodeJS.Signals, listener: () => void) => listeners.set(name, listener),
      exit: (code: number) => exited(code),
    },
  };
}

const until = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 15_000, interval: 100 });

describe('P1-36 worker composition', () => {
  it('the worker purges again after an hour, without a restart', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const process = fakeProc();
    try {
      await key('at-start', '25 hours');
      const worker = await runWorker({
        env: workerEnv(),
        proc: process.proc,
        withDatabase: true,
      });
      try {
        await until(async () => expect(await keys()).toEqual([]));
        // The start-up round has finished once the last job has run.
        await new Promise((resolve) => setTimeout(resolve, 500));
        const seeded = await oldAndNew();
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(await keys()).toEqual(['new', 'old']);
        await vi.advanceTimersByTimeAsync(HOUR);
        await until(() => expectOnlyNew(seeded));
      } finally {
        await worker?.app.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('SIGTERM during a running purge lets it finish and exits with code 0', async () => {
    await key('old', '25 hours');
    const holder = await sandbox.connect(sandbox.superUrl());
    const process = fakeProc();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM idempotency_keys FOR UPDATE');
      await runWorker({
        env: workerEnv({ DB_LOCK_TIMEOUT_MS: '30000', SHUTDOWN_TIMEOUT_MS: '20000' }),
        proc: process.proc,
        withDatabase: true,
      });
      // The purge is now waiting for the lock.
      await until(async () => {
        const waiting = await rows(
          `SELECT 1 FROM pg_stat_activity
           WHERE usename = $1 AND wait_event_type = 'Lock' AND query ILIKE '%purge_idempotency_keys%'`,
          [sandbox.appRole],
        );
        expect(waiting).toHaveLength(1);
      });
      let exited = false;
      void process.exitCode.then(() => (exited = true));
      process.signal('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(exited).toBe(false);
      await holder.query('ROLLBACK');
      expect(await process.exitCode).toBe(0);
      expect(await keys()).toEqual([]);
    } finally {
      await holder.end();
    }
  });
});

// ---------------------------------------------------------------------------------------------

describe('P1-36 the real worker process', () => {
  const children: ChildProcess[] = [];

  beforeAll(() => {
    const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
      cwd: serverDir,
      stdio: 'pipe',
    });
  }, 180_000);

  afterAll(() => {
    for (const child of children) child.kill();
  });

  function startWorker(extra: Record<string, string> = {}) {
    const output: string[] = [];
    const child = spawn(process.execPath, ['dist/main-worker.js'], {
      cwd: serverDir,
      env: { ...workerEnv({ LOG_LEVEL: 'info', ...extra }), SystemRoot: process.env.SystemRoot },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    child.stdout.on('data', (d: Buffer) => output.push(d.toString()));
    child.stderr.on('data', (d: Buffer) => output.push(d.toString()));
    const lines = () =>
      output
        .join('')
        .split('\n')
        .filter((l) => l.startsWith('{'))
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    const stop = async () => {
      if (child.exitCode !== null) return;
      const closed = new Promise((resolve) => child.once('close', resolve));
      child.kill();
      await closed;
    };
    return { child, lines, text: () => output.join(''), stop };
  }

  it('dist/main-worker.js purges on start-up, keeps running and logs no row contents', async () => {
    const seeded = await oldAndNew();
    const secrets = (await rows('SELECT token_hash AS h FROM operator_session_retired_tokens'))
      .concat(await rows('SELECT identifier_hash AS h FROM login_attempts'))
      .concat(await rows('SELECT request_hash AS h FROM idempotency_keys'))
      .map((r) => String(r.h));
    const worker = startWorker();
    try {
      await until(async () => {
        expect(worker.child.exitCode, worker.text()).toBeNull();
        await expectOnlyNew(seeded);
        expect(worker.lines().filter((l) => l.event === 'purge_completed')).toHaveLength(3);
      });
      await new Promise((resolve) => setTimeout(resolve, 2000));
      expect(worker.child.exitCode).toBeNull();
      expect(worker.lines().filter((l) => l.level === 'error')).toEqual([]);
      for (const secret of secrets) expect(worker.text()).not.toContain(secret);
      expect(worker.text()).not.toContain('10.0.0.');
    } finally {
      await worker.stop();
    }
  });

  it('dist/main-worker.js logs an error alert for a failing purge and runs the others', async () => {
    await oldAndNew();
    const holder = await sandbox.connect(sandbox.superUrl());
    let worker: ReturnType<typeof startWorker> | undefined;
    try {
      // The first purge waits for this row and is ended by the lock timeout.
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM idempotency_keys WHERE key = 'old' FOR UPDATE`);
      worker = startWorker({ DB_LOCK_TIMEOUT_MS: '500' });
      const running = worker;
      await until(async () => {
        expect(running.lines()).toContainEqual(
          expect.objectContaining({
            level: 'error',
            service: 'worker',
            event: 'purge_failed',
            job: 'idempotency_keys',
          }),
        );
        expect(await attempts()).toEqual(['10.0.0.2']);
        expect(await sessionIds()).toHaveLength(2);
      });
      expect(await keys()).toEqual(['new', 'old']);
      expect(running.child.exitCode).toBeNull();
    } finally {
      await worker?.stop();
      await holder.end();
    }
  });
});

// ---------------------------------------------------------------------------------------------

interface Reply {
  status: number;
  token: string;
  json: { accessToken: string; code: string };
}

async function call(path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
  const res = await fetch(`${base}${path}`, {
    method: body === undefined && path.endsWith('/sessions') ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  return {
    status: res.status,
    token: /club_refresh=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1] ?? '',
    json: (text === '' ? {} : JSON.parse(text)) as Reply['json'],
  };
}
const login = (username: string) => call('/auth/login', {}, { username, password: PASSWORD });
const refresh = (token: string) =>
  call('/auth/refresh', { ...web, cookie: `__Secure-club_refresh=${token}` });
const listSessions = (access: string) =>
  call('/auth/sessions', { authorization: `Bearer ${access}` });
const sessionOfUser = async (operatorId: string) =>
  rows('SELECT id, revoked_at FROM operator_sessions WHERE operator_id = $1', [operatorId]);

describe('P1-36 sign-in and refresh around a purge', () => {
  it('sign-in and refresh succeed while a purge of all three is still open', async () => {
    const user = await seedOperator();
    const first = await login(user.username);
    expect(first.status).toBe(200);
    await key('old', '25 hours');
    await attempt('127.0.0.1', '91 days');
    await sessionOf(user.id, '91 days', undefined, 3);

    const holder = await sandbox.connect(sandbox.appUrl());
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT purge_idempotency_keys(interval '24 hours')`);
      await holder.query(`SELECT purge_login_attempts(interval '90 days')`);
      await holder.query(`SELECT purge_session_history(interval '90 days', 5000)`);
      // Not committed: everything the purge deleted is still locked.
      const rotated = await refresh(first.token);
      expect(rotated.status).toBe(200);
      expect((await refresh(rotated.token)).status).toBe(200);
      expect((await login(user.username)).status).toBe(200);
      await holder.query('COMMIT');
    } finally {
      await holder.end();
    }
    expect(await keys()).toEqual([]);
    expect((await sessionOfUser(user.id)).length).toBe(2);
  });

  it('sign-ins and refresh chains all succeed while purges run again and again', async () => {
    const users = [await seedOperator(), await seedOperator(), await seedOperator()];
    const old = await seedOperator();
    const run = purger();
    let done = false;
    const purging = (async () => {
      while (!done) {
        await sessionOf(old.id, '91 days', undefined, 5);
        await attempt('10.9.9.9', '91 days');
        await run.purger.runOnce();
      }
    })();
    try {
      await Promise.all(
        users.map(async (user) => {
          let reply = await login(user.username);
          for (let i = 0; i < 15; i++) {
            expect(reply.status).toBe(200);
            reply = await refresh(reply.token);
          }
          expect(reply.status).toBe(200);
        }),
      );
    } finally {
      done = true;
      await purging;
    }
    expect(run.alerts).toEqual([]);
    for (const user of users) {
      const [session] = await sessionOfUser(user.id);
      expect(session?.revoked_at).toBeNull();
    }
  });

  it('refresh-token reuse is still detected after a purge and revokes the family', async () => {
    const user = await seedOperator();
    const first = await login(user.username);
    const second = await refresh(first.token);
    const third = await refresh(second.token);
    expect(third.status).toBe(200);
    await sessionOf(user.id, '91 days', undefined, 3);
    await purger().purger.runOnce();
    const [family] = await sessionOfUser(user.id);
    expect(await sessionOfUser(user.id)).toHaveLength(1);
    expect(await tokenCount(String(family?.id))).toBe(2);

    // The oldest token of the live family, not just the latest one.
    expect((await refresh(first.token)).status).toBe(401);
    expect((await refresh(third.token)).status).toBe(401);
    const [after] = await sessionOfUser(user.id);
    expect(after?.revoked_at).not.toBeNull();
    const audit = await rows(
      `SELECT 1 FROM audit_log WHERE entity_id = $1 AND action = 'operator_session.refresh_reuse_detected'`,
      [family?.id],
    );
    expect(audit).toHaveLength(1);
  });

  it('tokens of a purged session get a plain 401 and its audit entries remain', async () => {
    const user = await seedOperator();
    const first = await login(user.username);
    const second = await refresh(first.token);
    const [family] = await sessionOfUser(user.id);
    const auditCount = async () =>
      Number(
        (
          await rows('SELECT count(*)::int AS n FROM audit_log WHERE entity_id = $1', [family?.id])
        )[0]?.n,
      );
    const before = await auditCount();
    // 91 days pass for this session alone; only the superuser can move an expiry back.
    await asSuper(async (c) => {
      await c.query(`ALTER TABLE operator_sessions DISABLE TRIGGER USER`);
      await c.query(
        `UPDATE operator_sessions SET created_at = now() - interval '200 days',
           last_used_at = now() - interval '200 days', expires_at = now() - interval '91 days'
         WHERE id = $1`,
        [family?.id],
      );
      await c.query(`ALTER TABLE operator_sessions ENABLE TRIGGER USER`);
    });
    await purger().purger.runOnce();
    expect(await sessionOfUser(user.id)).toEqual([]);
    for (const token of [first.token, second.token]) {
      const reply = await refresh(token);
      expect(reply.status).toBe(401);
      expect(reply.json.code).toBe('refresh_token_invalid');
    }
    expect((await listSessions(second.json.accessToken)).status).toBe(401);
    expect(await auditCount()).toBe(before);
    expect((await login(user.username)).status).toBe(200);
  });
});
