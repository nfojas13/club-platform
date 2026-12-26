import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runApi } from '../../src/bootstrap/run.js';
import type { ProcessLike } from '../../src/bootstrap/shutdown.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { HealthService } from '../../src/modules/health/index.js';
import { freePort, validEnv } from '../helpers.js';
import { ApiHarness, type ApiReply } from './api-harness.js';
import { Sandbox } from './sandbox.js';

/**
 * P1-29 `GET /status`, written from ADR 0017 ("Public status") and the contract's getPublicStatus.
 *
 * The dependency checks are counted with an extra readiness check ("canary") that the test registers
 * next to the real database check. The reuse time is real time: the server runs with its own clock,
 * so these tests wait it out, always with about a second to spare on either side.
 */

const REUSE_MS = 5000;
/** Long enough for a finished answer to be stale. */
const expire = () => sleep(REUSE_MS + 300);

const document = JSON.parse(
  readFileSync(createRequire(import.meta.url).resolve('@club/contracts/openapi.json'), 'utf8'),
) as object;
const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
addFormats.default(ajv);
ajv.addVocabulary(Object.keys(document));
ajv.addSchema(document, 'api');

function matches(schema: string, value: unknown): void {
  const validate = ajv.getSchema(`api#/components/schemas/${schema}`);
  expect(validate, `no schema ${schema} in the contract`).toBeDefined();
  expect(validate?.(value), ajv.errorsText(validate?.errors)).toBe(true);
}

/** A readiness check the test controls and counts. */
class Canary {
  runs = 0;
  mode: 'ok' | 'false' | 'throws' | 'hangs' = 'ok';
  #held: Promise<void> | undefined;

  readonly check = async (): Promise<boolean> => {
    this.runs += 1;
    await this.#held;
    if (this.mode === 'hangs') return new Promise<boolean>(() => {});
    if (this.mode === 'throws') {
      throw new Error('connect ECONNREFUSED db.internal:5432 password=hunter2');
    }
    return this.mode === 'ok';
  };

  /** Checks that start from now on do not finish until the returned release is called. */
  hold(): () => void {
    let release = (): void => {};
    this.#held = new Promise((resolve) => (release = resolve));
    return () => {
      this.#held = undefined;
      release();
    };
  }
}

/** Words that would tell an anonymous caller about the inside of the server. */
const LEAKS =
  /database|postgres|redis|canary|hunter2|password|econn|db\.internal|5432|127\.0\.0\.1|localhost|shutting|draining|timeout|version|uptime|club_it_/i;

function expectNothingLeaks(reply: ApiReply): void {
  expect(reply.text).not.toMatch(LEAKS);
  for (const [name, value] of reply.headers) {
    // The request id is random, the date is the time of day, and keep-alive is the HTTP server's.
    if (['x-request-id', 'date', 'keep-alive', 'connection'].includes(name)) continue;
    expect(`${name}: ${value}`).not.toMatch(LEAKS);
  }
  for (const name of ['server', 'x-powered-by', 'server-timing', 'retry-after']) {
    expect(reply.headers.has(name), name).toBe(false);
  }
}

function expectNeverStored(reply: ApiReply): void {
  expect(reply.headers.get('cache-control')).toBe('no-store');
  expect(reply.headers.get('pragma')).toBe('no-cache');
}

function expectServing(reply: ApiReply): void {
  expect(reply.status, reply.text).toBe(200);
  expect(reply.json).toEqual({ status: 'ok' });
  matches('PublicStatus', reply.json);
  expectNeverStored(reply);
  expectNothingLeaks(reply);
}

function expectNotReady(reply: ApiReply): void {
  expect(reply.status, reply.text).toBe(503);
  expect(reply.headers.get('content-type')).toMatch(/^application\/problem\+json/);
  matches('Problem', reply.json);
  expect(reply.json).toMatchObject({ status: 503, code: 'not_ready' });
  expect(reply.json).not.toHaveProperty('detail');
  expect(reply.json).not.toHaveProperty('errors');
  expectNeverStored(reply);
  expectNothingLeaks(reply);
}

describe('GET /status', () => {
  let harness: ApiHarness;
  const canary = new Canary();

  beforeAll(async () => {
    harness = await ApiHarness.start();
    harness.app.get(HealthService).register({ name: 'canary', check: canary.check });
  });

  afterAll(async () => {
    await harness?.close();
  });

  const status = (headers: Record<string, string> = {}) =>
    harness.request('GET', '/status', { headers });
  const many = (n: number) => Array.from({ length: n }, () => status());
  const internalReady = () => harness.request('GET', '/health/ready', { listener: 'internal' });

  it('answers 200 {"status":"ok"} to an anonymous caller, never stored', async () => {
    expectServing(await status());
  });

  it('ignores a credential that is worth nothing: there is no sign-in to fail', async () => {
    expectServing(await status({ authorization: 'Bearer not-a-token' }));
    expectServing(await status({ cookie: '__Secure-club_refresh=junk' }));
  });

  it('the internal listener answers 404', async () => {
    const reply = await harness.request('GET', '/status', { listener: 'internal' });
    expect(reply.status).toBe(404);
  });

  it('callers that arrive while a check runs share it', async () => {
    await expire();
    const before = canary.runs;
    const release = canary.hold();
    const waiting = many(40);
    // Under the 2 s limit of one check: the requests arrive while it is still running.
    await sleep(600);
    const latecomers = many(10);
    await sleep(200);
    release();
    for (const reply of await Promise.all([...waiting, ...latecomers])) expectServing(reply);
    expect(canary.runs - before).toBe(1);
  });

  it('reuses a good answer for 5 s, with no rate limit, then checks again', async () => {
    await expire();
    const before = canary.runs;
    expectServing(await status());
    for (const reply of await Promise.all(many(200))) expect(reply.status).toBe(200);
    await sleep(3500);
    expectServing(await status());
    expect(canary.runs - before).toBe(1);
    await expire();
    expectServing(await status());
    expect(canary.runs - before).toBe(2);
  });

  it('counts the 5 s from when the check finished, not from when it started', async () => {
    await expire();
    const before = canary.runs;
    const release = canary.hold();
    const first = status();
    await sleep(1500);
    release();
    expectServing(await first);
    // 5.5 s after the check started, 4 s after it finished.
    await sleep(4000);
    expectServing(await status());
    expect(canary.runs - before).toBe(1);
  });

  it.each(['false', 'throws'] as const)(
    'a failed check (%s) answers 503 not_ready with no detail, and the failure is reused too',
    async (mode) => {
      await expire();
      const before = canary.runs;
      canary.mode = mode;
      try {
        for (const reply of await Promise.all(many(20))) expectNotReady(reply);
        // Repaired, but the answer is up to 5 s old.
        canary.mode = 'ok';
        await sleep(3000);
        expectNotReady(await status());
        expect(canary.runs - before).toBe(1);
        await expire();
        expectServing(await status());
        expect(canary.runs - before).toBe(2);
      } finally {
        canary.mode = 'ok';
      }
    },
  );

  it('a dependency that never answers gives 503 within a few seconds, and is not asked again', async () => {
    await expire();
    const before = canary.runs;
    canary.mode = 'hangs';
    try {
      const started = performance.now();
      for (const reply of await Promise.all(many(10))) expectNotReady(reply);
      expect(performance.now() - started).toBeLessThan(10_000);
      expectNotReady(await status());
      expect(canary.runs - before).toBe(1);
    } finally {
      canary.mode = 'ok';
    }
  });

  it('the internal /health/ready stays uncached and does not renew the public answer', async () => {
    await expire();
    expectServing(await status());
    canary.mode = 'false';
    try {
      const internal = await internalReady();
      expect(internal.status).toBe(503);
      // The internal listener still names the failed check; the public one serves its cached answer.
      expect(internal.json?.detail).toContain('canary');
      expectServing(await status());
      await expire();
      expectNotReady(await status());
    } finally {
      canary.mode = 'ok';
    }
  });

  it('follows the real database: 503 while it is unreachable, 200 once it is back', async () => {
    await expire();
    const { database, appRole } = harness.sandbox;
    const admin = await harness.sandbox.superClient('postgres');
    try {
      expectServing(await status());
      await admin.query(`ALTER DATABASE ${database} ALLOW_CONNECTIONS false`);
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND usename = $2`,
        [database, appRole],
      );
      await expire();
      const down = await status();
      expectNotReady(down);
      expect(down.text).not.toContain(database);
      expect(down.text).not.toContain(appRole);
    } finally {
      await admin.query(`ALTER DATABASE ${database} ALLOW_CONNECTIONS true`);
      await admin.end();
    }
    await expire();
    expectServing(await status());
  });

  // Last: a process that is shutting down stays so.
  it('rule-11 shutting down answers 503 at once, over a cached ok and a check in flight', async () => {
    await expire();
    const release = canary.hold();
    const before = canary.runs;
    const inFlight = status();
    await sleep(300);
    harness.app.get(HealthService).beginDrain();
    const during = await status();
    release();
    expectNotReady(during);
    expectNotReady(await inFlight);
    for (const reply of await Promise.all(many(10))) expectNotReady(reply);
    expect(canary.runs - before).toBe(1);
  });
});

describe('GET /status while dependency checks fail', () => {
  const connectionString = 'postgres://club_app:s3cr3t-pass@db.internal:5432/club';
  let harness: ApiHarness;

  beforeAll(async () => {
    harness = await ApiHarness.start();
    const health = harness.app.get(HealthService);
    health.register({ name: 'payments-probe', check: () => Promise.resolve(false) });
    health.register({
      name: 'queue-probe',
      check: () => Promise.reject(new Error(`cannot connect to ${connectionString}`)),
    });
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('answers exactly title, status and code: no check name and no error message anywhere', async () => {
    const reply = await harness.request('GET', '/status');
    expect(reply.status).toBe(503);
    expect(reply.json).toEqual({ title: 'Service unavailable', status: 503, code: 'not_ready' });
    const everything = [reply.text, ...[...reply.headers].map(([n, v]) => `${n}: ${v}`)].join('\n');
    for (const secret of [
      'payments-probe',
      'queue-probe',
      'cannot connect',
      connectionString,
      's3cr3t-pass',
      'club_app',
      'db.internal',
    ]) {
      expect(everything).not.toContain(secret);
    }
    // The control: both checks really failed, as the internal listener says.
    const internal = await harness.request('GET', '/health/ready', { listener: 'internal' });
    expect(internal.json?.detail).toBe('Not ready: payments-probe, queue-probe');
  });
});

class FakeProcess extends EventEmitter implements ProcessLike {
  readonly exits: number[] = [];
  private onExit: (() => void) | undefined;
  readonly exited = new Promise<void>((resolve) => (this.onExit = resolve));

  exit(code: number): void {
    this.exits.push(code);
    this.onExit?.();
  }
}

describe('GET /status of the real API process', () => {
  let sandbox: Sandbox;

  beforeAll(async () => {
    sandbox = await Sandbox.create();
    await sandbox.migrate(defaultMigrationsDir());
  });

  afterAll(async () => {
    await sandbox?.destroy();
  });

  it('rule-11 a stop signal turns a cached ok into 503 while requests are still served', async () => {
    const proc = new FakeProcess();
    const port = await freePort();
    const running = await runApi({
      env: {
        ...validEnv,
        DATABASE_URL: sandbox.appUrl(),
        API_PORT: String(port),
        INTERNAL_PORT: String(await freePort()),
        LOG_LEVEL: 'silent',
        SHUTDOWN_GRACE_MS: '3000',
      },
      proc,
      withDatabase: true,
      stderr: () => {},
    });
    expect(running).toBeDefined();
    const get = () => fetch(`http://127.0.0.1:${port}/api/v1/status`);
    let stopped = false;
    try {
      const up = await get();
      expect(up.status).toBe(200);
      expect(await up.json()).toEqual({ status: 'ok' });

      stopped = true;
      proc.emit('SIGTERM');
      const down = await get();
      expect(down.status).toBe(503);
      expect(down.headers.get('cache-control')).toBe('no-store');
      const body = (await down.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ code: 'not_ready' });
      expect(body).not.toHaveProperty('detail');
    } finally {
      // Once only: a second signal means "exit now", with code 1.
      if (!stopped) proc.emit('SIGTERM');
      await proc.exited;
    }
    expect(proc.exits).toEqual([0]);
  });
});
