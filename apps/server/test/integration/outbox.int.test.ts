import { Injectable, type INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { sql } from 'drizzle-orm';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/app.module.js';
import { loadConfig } from '../../src/common/config/config.js';
import { NestLogger } from '../../src/common/logging/logger.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { Database } from '../../src/db/database.js';
import { DatabaseModule } from '../../src/db/database.module.js';
import { OutboxRepository } from '../../src/db/outbox/index.js';
import {
  OutboxDispatcher,
  OutboxModule,
  OutboxPermanentError,
  OutboxPublisher,
  OutboxService,
  type DispatcherOptions,
  type OutboxConsumer,
  type OutboxEventEnvelope,
} from '../../src/outbox/index.js';
import { captureLogger, validEnv } from '../helpers.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

/**
 * P1-13, the outbox, against real PostgreSQL as the application role. The superuser connection is
 * used only to look at rows and to move a retry time forward.
 */

let sandbox: Sandbox;
const opened: Database[] = [];
const AGGREGATE = '0194f5a0-0000-7000-8000-000000000001';

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
});
beforeEach(async () => {
  // Every test starts without the rows of the one before (the superuser may delete; the app role may not).
  await sandbox.as(sandbox.superUrl(), async (c) => {
    await c.query('DELETE FROM outbox_deliveries');
    await c.query('DELETE FROM outbox_events');
  });
});
afterEach(async () => {
  await Promise.all(opened.splice(0).map((db) => db.close()));
});
afterAll(async () => {
  await sandbox.destroy();
});

function setup(consumers: readonly string[] = ['alpha', 'beta']) {
  const { logger, capture } = captureLogger();
  const db = Database.fromConfig(
    loadConfig({ ...validEnv, DATABASE_URL: sandbox.appUrl() }),
    logger,
  );
  opened.push(db);
  const repository = new OutboxRepository(db);
  const publisher = new OutboxPublisher(repository, consumers);
  return { db, repository, publisher, logger, capture };
}
type Harness = ReturnType<typeof setup>;

const inTx = <T>(
  db: Database,
  work: (tx: Parameters<Parameters<Database['withTransaction']>[1]>[0]) => Promise<T>,
) => db.withTransaction({ isolation: 'read committed' }, work);

const publishOne = (
  h: Harness,
  payload: Record<string, unknown> = { n: 1 },
  type = 'test.happened',
) =>
  inTx(h.db, (tx) =>
    h.publisher.publish(tx, { type, aggregateType: 'thing', aggregateId: AGGREGATE, payload }),
  );

const asSuper = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.superUrl(), work);
const asApp = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.appUrl(), work);

interface DeliveryRow {
  event_id: string;
  consumer: string;
  status: string;
  attempts: number;
  last_error: string | null;
  lease_token: string | null;
  failed_at: Date | null;
  delivered_at: Date | null;
  seconds_until_retry: number;
}

const deliveries = (eventId: string) =>
  asSuper(
    (c) =>
      rowsOf(
        c,
        `SELECT event_id, consumer, status, attempts, last_error, lease_token, failed_at, delivered_at,
                extract(epoch FROM next_attempt_at - now())::float AS seconds_until_retry
         FROM outbox_deliveries WHERE event_id = $1 ORDER BY consumer`,
        [eventId],
      ) as unknown as Promise<DeliveryRow[]>,
  );

const deliveryOf = async (eventId: string, consumer: string) => {
  const row = (await deliveries(eventId)).find((r) => r.consumer === consumer);
  if (row === undefined) throw new Error('no such delivery');
  return row;
};

const forceDue = (eventId: string) =>
  asSuper((c) =>
    c.query(
      "UPDATE outbox_deliveries SET next_attempt_at = now() WHERE event_id = $1 AND status = 'pending'",
      [eventId],
    ),
  );

class Recorder implements OutboxConsumer {
  readonly seen: OutboxEventEnvelope[] = [];
  behaviour: (event: OutboxEventEnvelope, signal: AbortSignal) => Promise<void> = () =>
    Promise.resolve();
  constructor(readonly name: string) {}
  async handle(event: OutboxEventEnvelope, signal: AbortSignal): Promise<void> {
    this.seen.push(event);
    await this.behaviour(event, signal);
  }
}

const FAST: Partial<DispatcherOptions> = {
  leaseMs: 2000,
  handlerTimeoutMs: 1000,
  pollIntervalMs: 50,
  stopTimeoutMs: 3000,
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => Promise<boolean> | boolean, what: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('events are stored only if the transaction commits', () => {
  it('leaves no event and no delivery after a rollback', async () => {
    const h = setup();
    await expect(
      inTx(h.db, async (tx) => {
        await h.publisher.publish(tx, {
          type: 'test.rolled_back',
          aggregateType: 'thing',
          aggregateId: AGGREGATE,
          payload: {},
        });
        throw new Error('the business change failed');
      }),
    ).rejects.toThrow('the business change failed');
    const rows = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT (SELECT count(*)::int FROM outbox_events WHERE type = 'test.rolled_back') AS events,
                (SELECT count(*)::int FROM outbox_deliveries d JOIN outbox_events e ON e.id = d.event_id
                  WHERE e.type = 'test.rolled_back') AS deliveries`,
      ),
    );
    expect(rows[0]).toEqual({ events: 0, deliveries: 0 });
  });

  it('stores the event and one pending delivery per consumer after a commit', async () => {
    const h = setup();
    const id = await publishOne(h, { amount: 5 });
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const rows = await deliveries(id);
    expect(rows.map((r) => [r.consumer, r.status, r.attempts])).toEqual([
      ['alpha', 'pending', 0],
      ['beta', 'pending', 0],
    ]);
  });

  it('refuses an invalid event, a secret-looking key and an oversized payload, and stores nothing', async () => {
    const h = setup();
    const base = { type: 'bad.event', aggregateType: 'thing', aggregateId: AGGREGATE, payload: {} };
    const bad: Record<string, unknown>[] = [
      { ...base, type: 'Bad Type' },
      { ...base, aggregateId: 'not-a-uuid' },
      { ...base, extra: 1 },
      { ...base, payload: { nested: { apiKey: 'x' } } },
      { ...base, payload: { big: 'x'.repeat(70_000) } },
      { ...base, payload: { n: 10n } },
    ];
    for (const input of bad) {
      await expect(
        inTx(h.db, (tx) => h.publisher.publish(tx, input as never)),
      ).rejects.toMatchObject({
        name: 'OutboxEventError',
      });
    }
    const [row] = await asSuper((c) =>
      rowsOf(c, `SELECT count(*)::int AS n FROM outbox_events WHERE type = 'bad.event'`),
    );
    expect(row).toEqual({ n: 0 });
  });

  it('gives the application role no way to change or delete an event, or to delete a delivery', async () => {
    const h = setup();
    const id = await publishOne(h);
    const state = (text: string, values: unknown[] = []) =>
      asApp((c) => sqlStateOfFailure(c.query(text, values)));
    expect(await state(`UPDATE outbox_events SET type = 'x.y' WHERE id = $1`, [id])).toBe('42501');
    expect(await state('DELETE FROM outbox_events WHERE id = $1', [id])).toBe('42501');
    expect(await state('DELETE FROM outbox_deliveries WHERE event_id = $1', [id])).toBe('42501');
    // The table refuses a lease without a time, and a lease on a delivery that has ended.
    expect(
      await state(
        `UPDATE outbox_deliveries SET lease_token = gen_random_uuid() WHERE event_id = $1`,
        [id],
      ),
    ).toBe('23514');
    expect(
      await state(
        `UPDATE outbox_deliveries SET status = 'failed', lease_token = gen_random_uuid(), leased_until = now() WHERE event_id = $1`,
        [id],
      ),
    ).toBe('23514');
    // The key of a delivery never changes.
    expect(
      await state(`UPDATE outbox_deliveries SET consumer = 'gamma' WHERE event_id = $1`, [id]),
    ).not.toBeUndefined();
  });
});

describe('every consumer gets every event at least once', () => {
  it('delivers each committed event to every consumer, with the dedupe key', async () => {
    const h = setup();
    const alpha = new Recorder('alpha');
    const beta = new Recorder('beta');
    const dispatcher = new OutboxDispatcher(h.repository, [alpha, beta], h.logger, FAST);
    const ids = [
      await publishOne(h, { n: 1 }, 'order.created'),
      await publishOne(h, { n: 2 }, 'order.paid'),
      await publishOne(h, { n: 3 }, 'order.shipped'),
    ];
    while ((await dispatcher.runOnce()) > 0) {
      /* until nothing is due */
    }
    for (const consumer of [alpha, beta]) {
      expect(consumer.seen.map((e) => e.eventId).sort()).toEqual([...ids].sort());
    }
    const first = alpha.seen.find((e) => e.eventId === ids[0]);
    expect(first).toMatchObject({
      type: 'order.created',
      schemaVersion: 1,
      aggregateType: 'thing',
      aggregateId: AGGREGATE,
      payload: { n: 1 },
      attempt: 1,
    });
    expect(first?.occurredAt).toBeInstanceOf(Date);
    for (const id of ids) {
      for (const row of await deliveries(id)) {
        expect(row).toMatchObject({
          status: 'delivered',
          attempts: 1,
          last_error: null,
          lease_token: null,
        });
        expect(row.delivered_at).toBeInstanceOf(Date);
      }
    }
  });

  it('delivers again after a worker is killed in the middle of a delivery', async () => {
    const h = setup(['alpha']);
    const id = await publishOne(h);
    // The worker that dies: it claims the delivery and never reports back.
    const claimed = await h.repository.claim({
      consumer: 'alpha',
      batchSize: 5,
      leaseMs: 400,
      maxAttempts: 10,
      leaseToken: '11111111-1111-4111-8111-111111111111',
    });
    expect(claimed).toHaveLength(1);

    const alpha = new Recorder('alpha');
    const survivor = new OutboxDispatcher(h.repository, [alpha], h.logger, FAST);
    // While the dead worker's lease runs, nothing else takes the delivery.
    expect(await survivor.runOnce()).toBe(0);
    await sleep(500);
    expect(await survivor.runOnce()).toBe(1);
    expect(alpha.seen.map((e) => [e.eventId, e.attempt])).toEqual([[id, 2]]);
    expect(await deliveryOf(id, 'alpha')).toMatchObject({ status: 'delivered', attempts: 2 });

    // The dead worker comes back late: its result is refused and changes nothing.
    const [late] = claimed;
    expect(await h.repository.markDelivered(late as never)).toBe(false);
    expect(await h.repository.markFailed(late as never, 'Late', 1000)).toBe(false);
    expect(await deliveryOf(id, 'alpha')).toMatchObject({ status: 'delivered', last_error: null });
  });

  it('refuses the late result of a dead worker while a second live lease holds the row (the fence)', async () => {
    const h = setup(['alpha']);
    const id = await publishOne(h);
    const dead = await h.repository.claim({
      consumer: 'alpha',
      batchSize: 1,
      leaseMs: 300,
      maxAttempts: 10,
      leaseToken: '11111111-1111-4111-8111-111111111111',
    });
    await sleep(400);
    const live = await h.repository.claim({
      consumer: 'alpha',
      batchSize: 1,
      leaseMs: 60_000,
      maxAttempts: 10,
      leaseToken: '22222222-2222-4222-8222-222222222222',
    });
    expect(live).toHaveLength(1);
    const before = await deliveryOf(id, 'alpha');
    expect(before).toMatchObject({
      status: 'pending',
      attempts: 2,
      lease_token: '22222222-2222-4222-8222-222222222222',
    });
    // The dead worker's results arrive while the row is still pending under the second lease.
    expect(await h.repository.markDelivered(dead[0] as never)).toBe(false);
    expect(await h.repository.markFailed(dead[0] as never, 'Late', null)).toBe(false);
    expect(await h.repository.markFailed(dead[0] as never, 'Late', 1000)).toBe(false);
    const without = (row: DeliveryRow) => ({ ...row, seconds_until_retry: 0 });
    expect(without(await deliveryOf(id, 'alpha'))).toEqual(without(before));
    // The live worker's own result is accepted.
    expect(await h.repository.markDelivered(live[0] as never)).toBe(true);
    expect(await deliveryOf(id, 'alpha')).toMatchObject({ status: 'delivered' });
  });

  it('never gives the same delivery to two dispatchers at once', async () => {
    const one = setup(['alpha']);
    const two = setup(['alpha']);
    const ids = await inTx(one.db, async (tx) => {
      const made: string[] = [];
      for (let n = 0; n < 40; n++) {
        made.push(
          await one.publisher.publish(tx, {
            type: 'test.many',
            aggregateType: 'thing',
            aggregateId: AGGREGATE,
            payload: { n },
          }),
        );
      }
      return made;
    });
    const running = new Set<string>();
    const overlaps: string[] = [];
    const handled: string[] = [];
    const consumer = new Recorder('alpha');
    consumer.behaviour = async (event) => {
      if (running.has(event.eventId)) overlaps.push(event.eventId);
      running.add(event.eventId);
      await sleep(15);
      handled.push(event.eventId);
      running.delete(event.eventId);
    };
    const options = { ...FAST, batchSize: 5 };
    const d1 = new OutboxDispatcher(one.repository, [consumer], one.logger, options);
    const d2 = new OutboxDispatcher(two.repository, [consumer], two.logger, options);
    const drain = async (d: OutboxDispatcher) => {
      let total = 0;
      for (let idle = 0; idle < 2;) {
        const n = await d.runOnce();
        total += n;
        idle = n === 0 ? idle + 1 : 0;
      }
      return total;
    };
    const [a, b] = await Promise.all([drain(d1), drain(d2)]);
    expect(overlaps).toEqual([]);
    expect(a + b).toBe(40);
    expect([...handled].sort()).toEqual([...ids].sort());
  });
});

describe('failures retry with backoff and then stop in a visible failed state', () => {
  it('follows the backoff schedule, stops at the limit, can be listed and retried by hand', async () => {
    const h = setup(['alpha']);
    const alpha = new Recorder('alpha');
    alpha.behaviour = () => Promise.reject(new Error('the consumer is down'));
    // random() = 0 gives the lowest wait: half of 4 s, then half of 8 s.
    const dispatcher = new OutboxDispatcher(
      h.repository,
      [alpha],
      h.logger,
      { ...FAST, retry: { baseDelayMs: 4000, maxDelayMs: 60_000, maxAttempts: 3 } },
      { random: () => 0 },
    );
    const id = await publishOne(h);

    expect(await dispatcher.runOnce()).toBe(1);
    let row = await deliveryOf(id, 'alpha');
    expect(row).toMatchObject({
      status: 'pending',
      attempts: 1,
      last_error: 'Error',
      lease_token: null,
    });
    expect(row.seconds_until_retry).toBeGreaterThan(1);
    expect(row.seconds_until_retry).toBeLessThanOrEqual(2.1);
    // Not due yet.
    expect(await dispatcher.runOnce()).toBe(0);

    await forceDue(id);
    expect(await dispatcher.runOnce()).toBe(1);
    row = await deliveryOf(id, 'alpha');
    expect(row).toMatchObject({ status: 'pending', attempts: 2 });
    expect(row.seconds_until_retry).toBeGreaterThan(3);
    expect(row.seconds_until_retry).toBeLessThanOrEqual(4.1);

    await forceDue(id);
    expect(await dispatcher.runOnce()).toBe(1);
    row = await deliveryOf(id, 'alpha');
    expect(row).toMatchObject({
      status: 'failed',
      attempts: 3,
      last_error: 'Error',
      lease_token: null,
    });
    expect(row.failed_at).toBeInstanceOf(Date);
    // Failed means failed: nothing picks it up again.
    await forceDue(id);
    expect(await dispatcher.runOnce()).toBe(0);
    expect(h.capture.text).toContain('outbox delivery failed for good');

    const service = new OutboxService(h.repository);
    const failed = await service.listFailed({ consumer: 'alpha' });
    expect(
      failed.map((f) => [f.eventId, f.consumer, f.eventType, f.attempts, f.lastError]),
    ).toEqual([[id, 'alpha', 'test.happened', 3, 'Error']]);
    expect(failed[0]).not.toHaveProperty('payload');
    expect(await service.listFailed({ consumer: 'beta' })).toEqual([]);

    // A person puts it back: a fresh set of tries, and this time the consumer works.
    alpha.behaviour = () => Promise.resolve();
    expect(await service.retryFailed(id, 'alpha')).toBe(true);
    expect(await service.retryFailed(id, 'alpha')).toBe(false); // no longer failed
    expect(await deliveryOf(id, 'alpha')).toMatchObject({
      status: 'pending',
      attempts: 0,
      failed_at: null,
    });
    expect(await dispatcher.runOnce()).toBe(1);
    expect(await deliveryOf(id, 'alpha')).toMatchObject({
      status: 'delivered',
      attempts: 1,
      last_error: null,
    });
  });

  it('retries all failed deliveries of a consumer', async () => {
    const h = setup(['alpha']);
    const alpha = new Recorder('alpha');
    alpha.behaviour = () => Promise.reject(new OutboxPermanentError('never'));
    const dispatcher = new OutboxDispatcher(h.repository, [alpha], h.logger, FAST);
    const ids = [await publishOne(h), await publishOne(h)];
    await dispatcher.runOnce();
    const service = new OutboxService(h.repository);
    for (const id of ids) expect(await deliveryOf(id, 'alpha')).toMatchObject({ status: 'failed' });
    expect(await service.retryAllFailed('alpha', 10)).toBe(2);
    for (const id of ids)
      expect(await deliveryOf(id, 'alpha')).toMatchObject({ status: 'pending', attempts: 0 });
    expect(await service.retryAllFailed('alpha', 10)).toBe(0);
  });

  it('fails at once for a permanent error and for a handler that runs too long', async () => {
    const h = setup(['alpha']);
    const alpha = new Recorder('alpha');
    const dispatcher = new OutboxDispatcher(h.repository, [alpha], h.logger, {
      ...FAST,
      leaseMs: 1000,
      handlerTimeoutMs: 200,
    });
    alpha.behaviour = () =>
      Promise.reject(new OutboxPermanentError('the event can never be handled'));
    const permanent = await publishOne(h);
    await dispatcher.runOnce();
    expect(await deliveryOf(permanent, 'alpha')).toMatchObject({
      status: 'failed',
      attempts: 1,
      last_error: 'OutboxPermanentError',
    });

    let aborted = false;
    alpha.behaviour = (_event, signal) =>
      new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => {
          aborted = true;
          resolve();
        }),
      );
    const slow = await publishOne(h);
    await dispatcher.runOnce();
    expect(aborted).toBe(true);
    expect(await deliveryOf(slow, 'alpha')).toMatchObject({
      status: 'pending',
      attempts: 1,
      last_error: 'OutboxHandlerTimeoutError',
    });
  });

  it('moves a delivery whose lease ran out on its last try to failed', async () => {
    const h = setup(['alpha']);
    const id = await publishOne(h);
    for (let n = 1; n <= 2; n++) {
      const claimed = await h.repository.claim({
        consumer: 'alpha',
        batchSize: 1,
        leaseMs: 100,
        maxAttempts: 2,
        leaseToken: `2222222${n}-2222-4222-8222-222222222222`,
      });
      expect(claimed).toHaveLength(1);
      await sleep(150); // the worker dies, twice
    }
    const alpha = new Recorder('alpha');
    const dispatcher = new OutboxDispatcher(h.repository, [alpha], h.logger, {
      ...FAST,
      retry: { baseDelayMs: 1000, maxDelayMs: 1000, maxAttempts: 2 },
    });
    expect(await dispatcher.runOnce()).toBe(0);
    expect(alpha.seen).toEqual([]);
    expect(await deliveryOf(id, 'alpha')).toMatchObject({
      status: 'failed',
      attempts: 2,
      last_error: 'LeaseExpired',
      lease_token: null,
    });
  });

  it('stores no secret and no SQL text in last_error or in the log', async () => {
    const h = setup(['alpha']);
    const alpha = new Recorder('alpha');
    const leaky = [
      () =>
        Promise.reject(
          new Error(`password=hunter2 token: abc SELECT * FROM operators WHERE secret = 'x'`),
        ),
      () =>
        Promise.reject(
          Object.assign(new Error('INSERT INTO t VALUES (hunter2)'), {
            name: 'Boom',
            code: '23505',
          }),
        ),
      // Not even an Error.
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      () => Promise.reject('apiKey=hunter2'),
      () =>
        Promise.reject(
          Object.assign(new Error('x'), { name: 'bad name; DROP TABLE x', code: 'a b' }),
        ),
      // A real database error, as the data layer reports it.
      () =>
        inTx(h.db, async (tx) => {
          await tx.db.execute(
            sql`INSERT INTO outbox_events (id, type, aggregate_type, aggregate_id, payload, occurred_at)
              SELECT id, type, aggregate_type, aggregate_id, payload, occurred_at FROM outbox_events LIMIT 1`,
          );
        }),
    ];
    const dispatcher = new OutboxDispatcher(h.repository, [alpha], h.logger, {
      ...FAST,
      retry: { baseDelayMs: 1000, maxDelayMs: 1000, maxAttempts: 10 },
    });
    const stored: string[] = [];
    for (const behaviour of leaky) {
      alpha.behaviour = behaviour;
      const id = await publishOne(h, { flag: true });
      await dispatcher.runOnce();
      stored.push((await deliveryOf(id, 'alpha')).last_error ?? '');
    }
    expect(stored).toEqual([
      'Error',
      'Boom:23505',
      'NonErrorThrown',
      'Error',
      'DatabaseQueryError:23505',
    ]);
    for (const text of [stored.join('\n'), h.capture.text]) {
      expect(text).not.toMatch(/hunter2|SELECT|INSERT|DROP|operators|secret =/);
    }
  });
});

describe('graceful shutdown of the dispatcher', () => {
  it('waits for a running handler, records its result and claims nothing afterwards', async () => {
    const h = setup(['alpha']);
    const alpha = new Recorder('alpha');
    let finished = false;
    alpha.behaviour = async () => {
      await sleep(400);
      finished = true;
    };
    const dispatcher = new OutboxDispatcher(h.repository, [alpha], h.logger, FAST);
    dispatcher.start();
    const first = await publishOne(h);
    await waitFor(() => alpha.seen.length === 1, 'the handler to start');
    await dispatcher.stop();
    expect(finished).toBe(true);
    expect(await deliveryOf(first, 'alpha')).toMatchObject({ status: 'delivered' });

    const second = await publishOne(h);
    await sleep(300);
    expect(await deliveryOf(second, 'alpha')).toMatchObject({ status: 'pending', attempts: 0 });
    await dispatcher.stop(); // twice: nothing happens
  });

  it('stops at the timeout and leaves a delivery that is still running to be delivered again', async () => {
    const h = setup(['alpha']);
    const alpha = new Recorder('alpha');
    let release: () => void = () => undefined;
    alpha.behaviour = () => new Promise<void>((resolve) => (release = resolve));
    const dispatcher = new OutboxDispatcher(h.repository, [alpha], h.logger, {
      ...FAST,
      stopTimeoutMs: 100,
    });
    dispatcher.start();
    const id = await publishOne(h);
    await waitFor(() => alpha.seen.length === 1, 'the handler to start');
    const startedStopping = Date.now();
    await dispatcher.stop();
    expect(Date.now() - startedStopping).toBeLessThan(900);
    expect(h.capture.text).toContain('outbox dispatcher stopped with deliveries still running');
    expect(await deliveryOf(id, 'alpha')).toMatchObject({ status: 'pending', attempts: 1 });
    release();
    await sleep(200);
  });
});

@Injectable()
class NestRecorder implements OutboxConsumer {
  static readonly seen: string[] = [];
  static started = false;
  readonly name = 'nestc';
  async handle(event: OutboxEventEnvelope): Promise<void> {
    NestRecorder.started = true;
    await sleep(500);
    NestRecorder.seen.push(event.eventId);
  }
}

describe('in the worker process', () => {
  let app: INestApplicationContext | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('delivers through the module and finishes a running delivery before the database closes', async () => {
    const { logger } = captureLogger('debug', 'worker');
    const config = loadConfig({ ...validEnv, DATABASE_URL: sandbox.appUrl() });
    const database = DatabaseModule.register();
    app = await NestFactory.createApplicationContext(
      WorkerModule.register({ config, logger }, [
        database,
        OutboxModule.forWorker({
          imports: [database],
          consumerNames: ['nestc'],
          consumers: [NestRecorder],
        }),
      ]),
      { logger: new NestLogger(logger), abortOnError: false },
    );
    const db = app.get(Database, { strict: false });
    const publisher = app.get(OutboxPublisher, { strict: false });
    const id = await inTx(db, (tx) =>
      publisher.publish(tx, {
        type: 'nest.checked',
        aggregateType: 'thing',
        aggregateId: AGGREGATE,
        payload: {},
      }),
    );
    await waitFor(() => NestRecorder.started, 'the handler to start');
    // Closing now must wait for the handler and record its result, then close the pool.
    await app.close();
    app = undefined;
    expect(NestRecorder.seen).toEqual([id]);
    expect(await deliveryOf(id, 'nestc')).toMatchObject({ status: 'delivered', attempts: 1 });
  });
});

describe('the delivery states cannot go backwards (L1)', () => {
  it('lets the application role finish a delivery, retry a failed one as a fresh start, and nothing else', async () => {
    const h = setup(['alpha']);
    const id = await publishOne(h);
    const state = (text: string) => asApp((c) => sqlStateOfFailure(c.query(text, [id])));
    // pending -> failed, then failed -> pending only as a fresh start.
    expect(
      await state(
        `UPDATE outbox_deliveries SET status = 'failed', failed_at = now(), attempts = 3 WHERE event_id = $1`,
      ),
    ).toBeUndefined();
    expect(
      await state(
        `UPDATE outbox_deliveries SET status = 'delivered', delivered_at = now() WHERE event_id = $1`,
      ),
    ).toBe('CG004');
    expect(await state(`UPDATE outbox_deliveries SET status = 'pending' WHERE event_id = $1`)).toBe(
      'CG004',
    );
    expect(await h.repository.retryFailed({ eventId: id, consumer: 'alpha' })).toBe(true);
    // pending -> delivered, and then it is final.
    expect(
      await state(
        `UPDATE outbox_deliveries SET status = 'delivered', delivered_at = now() WHERE event_id = $1`,
      ),
    ).toBeUndefined();
    for (const change of [
      `status = 'pending'`,
      `status = 'failed', failed_at = now()`,
      `attempts = 0`,
      `last_error = 'x'`,
      `next_attempt_at = now()`,
    ]) {
      expect(
        await state(`UPDATE outbox_deliveries SET ${change} WHERE event_id = $1`),
        change,
      ).toBe('CG004');
    }
    expect(await deliveryOf(id, 'alpha')).toMatchObject({ status: 'delivered' });
  });

  it('refuses a change of a delivered row also for the superuser (the trigger is ENABLE ALWAYS)', async () => {
    const h = setup(['alpha']);
    const id = await publishOne(h);
    const claimed = await h.repository.claim({
      consumer: 'alpha',
      batchSize: 1,
      leaseMs: 5000,
      maxAttempts: 5,
      leaseToken: '33333333-3333-4333-8333-333333333333',
    });
    await h.repository.markDelivered(claimed[0] as never);
    const failure = await asSuper((c) =>
      sqlStateOfFailure(
        c.query(`UPDATE outbox_deliveries SET status = 'pending' WHERE event_id = $1`, [id]),
      ),
    );
    expect(failure).toBe('CG004');
  });
});

describe('purge_outbox (M2)', () => {
  const age = (eventId: string, days: number) =>
    asSuper((c) =>
      c.query(
        `UPDATE outbox_events SET occurred_at = now() - make_interval(days => $2) WHERE id = $1`,
        [eventId, days],
      ),
    );
  const deliverAged = (eventId: string, consumer: string, days: number) =>
    asSuper((c) =>
      c.query(
        `UPDATE outbox_deliveries SET status = 'delivered', delivered_at = now() - make_interval(days => $3)
         WHERE event_id = $1 AND consumer = $2`,
        [eventId, consumer, days],
      ),
    );
  const fail = (eventId: string, consumer: string) =>
    asSuper((c) =>
      c.query(
        `UPDATE outbox_deliveries SET status = 'failed', failed_at = now() - interval '30 days', attempts = 10
         WHERE event_id = $1 AND consumer = $2`,
        [eventId, consumer],
      ),
    );
  const purge = (retention: string, empty = '180 days', batch = 5000) =>
    asApp(async (c) =>
      Number(
        (
          (
            await c.query('SELECT purge_outbox_2($1::interval, $2::interval, $3::int) AS n', [
              retention,
              empty,
              batch,
            ])
          ).rows[0] as { n: string }
        ).n,
      ),
    );
  const events = () =>
    asSuper(async (c) =>
      (await rowsOf(c, 'SELECT id FROM outbox_events')).map((r) => r.id as string),
    );

  it('removes delivered deliveries and finished events, and never a pending or failed delivery', async () => {
    const h = setup(['alpha', 'beta']);
    const done = await publishOne(h, { n: 1 });
    const half = await publishOne(h, { n: 2 });
    const failed = await publishOne(h, { n: 3 });
    const recent = await publishOne(h, { n: 4 });
    for (const id of [done, half, failed, recent]) await age(id, 40);
    await deliverAged(done, 'alpha', 30);
    await deliverAged(done, 'beta', 30);
    await deliverAged(half, 'alpha', 30);
    await deliverAged(failed, 'alpha', 30);
    await fail(failed, 'beta');
    await deliverAged(recent, 'alpha', 1);
    await deliverAged(recent, 'beta', 1);

    const removed = await purge('14 days');
    expect(removed).toBe(2 + 1 + 1 + 1); // done: 2 deliveries + event; half: 1; failed: 1
    expect(new Set(await events())).toEqual(new Set([half, failed, recent]));
    expect((await deliveries(half)).map((d) => [d.consumer, d.status])).toEqual([
      ['beta', 'pending'],
    ]);
    expect((await deliveries(failed)).map((d) => [d.consumer, d.status])).toEqual([
      ['beta', 'failed'],
    ]);
    expect(await deliveries(recent)).toHaveLength(2);
    // Again: nothing more to remove.
    expect(await purge('14 days')).toBe(0);
  });

  it('is run through the repository and the lag query sees what is due (M4, L6)', async () => {
    const h = setup(['alpha', 'ghost']);
    const id = await publishOne(h);
    await asSuper((c) =>
      c.query(
        "UPDATE outbox_deliveries SET next_attempt_at = now() - interval '10 minutes' WHERE event_id = $1",
        [id],
      ),
    );
    const lag = await h.repository.pendingLag();
    expect(lag.map((l) => [l.consumer, l.pending])).toEqual([
      ['alpha', 1],
      ['ghost', 1],
    ]);
    expect(lag[0]?.oldestAgeMs).toBeGreaterThan(9 * 60_000);
    const seen: string[] = [];
    const dispatcher = new OutboxDispatcher(h.repository, [new Recorder('alpha')], h.logger, FAST, {
      onLag: (f) => seen.push(`${f.consumer}:${f.kind}`),
    });
    await dispatcher.checkLag();
    expect(seen).toEqual(['alpha:too_old', 'ghost:no_handler']);
    expect(
      await h.repository.purge({
        retentionDays: 30,
        emptyEventRetentionDays: 180,
        batchLimit: 5000,
      }),
    ).toBe(0);
  });

  it('keeps an event that never had a delivery for 180 days by default, and never under 30 (M-B)', async () => {
    const h = setup([]);
    const young = await publishOne(h);
    const middle = await publishOne(h);
    const old = await publishOne(h);
    await age(young, 20);
    await age(middle, 100);
    await age(old, 200);
    // A caller asking for 1 day gets the floor of 30: the 20 day old event stays, the 100 day old goes.
    expect(await purge('14 days', '1 day')).toBe(2);
    expect(await events()).toEqual([young]);
    await age(young, 40);
    expect(await purge('14 days')).toBe(0); // 180 days: a 40 day old event stays
    expect(await purge('14 days', '1 day')).toBe(1);
    expect(await events()).toEqual([]);
  });

  it('deletes at most one batch per call, and the caller repeats (L-D)', async () => {
    const h = setup(['alpha']);
    const ids: string[] = [];
    for (let n = 0; n < 130; n++) ids.push(await publishOne(h, { n }));
    await asSuper((c) =>
      c.query(
        `UPDATE outbox_events SET occurred_at = now() - interval '40 days';
         UPDATE outbox_deliveries SET status = 'delivered', delivered_at = now() - interval '30 days'`,
      ),
    );
    // The floor of a batch is 100: asking for 1 gives 100 deliveries (and their events at once).
    const first = await purge('14 days', '180 days', 1);
    expect(first).toBeGreaterThanOrEqual(200);
    expect(first).toBeLessThan(260);
    const second = await purge('14 days', '180 days', 1);
    expect(first + second).toBe(260);
    expect(await purge('14 days', '180 days', 1)).toBe(0);
    expect(await events()).toEqual([]);
  });

  it('refuses a delivered row without a delivery time (L-C)', async () => {
    const h = setup(['alpha']);
    const id = await publishOne(h);
    const failure = await asApp((c) =>
      sqlStateOfFailure(
        c.query(`UPDATE outbox_deliveries SET status = 'delivered' WHERE event_id = $1`, [id]),
      ),
    );
    expect(failure).toBe('23514');
  });

  it('never uses a retention shorter than 7 days', async () => {
    const h = setup(['alpha']);
    const young = await publishOne(h, { n: 1 });
    const old = await publishOne(h, { n: 2 });
    await age(young, 3);
    await deliverAged(young, 'alpha', 3);
    await age(old, 9);
    await deliverAged(old, 'alpha', 8);
    for (const retention of ['1 second', '0 seconds', '-5 days']) {
      // Only what is past 7 days goes, whatever the caller asks for.
      if (retention === '1 second') expect(await purge(retention)).toBe(2);
      else expect(await purge(retention)).toBe(0);
    }
    expect(await events()).toEqual([young]);
    expect(await deliveries(young)).toHaveLength(1);
  });

  it('is run by the application role only, and PUBLIC cannot execute it', async () => {
    const rows = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT has_function_privilege('${sandbox.appRole}', 'purge_outbox_2(interval, interval, integer)', 'EXECUTE') AS app,
                has_function_privilege('${sandbox.appRole}', 'purge_outbox(interval)', 'EXECUTE') AS app_old,
                (SELECT coalesce(bool_or(a.grantee = 0), false) FROM pg_proc p, aclexplode(p.proacl) a
                 WHERE p.proname LIKE 'purge\\_outbox%') AS public_can`,
      ),
    );
    expect(rows[0]).toEqual({ app: true, app_old: false, public_can: false });
    // The first version deleted events without deliveries after 7 days: it is closed to the application role.
    expect(await asApp((c) => sqlStateOfFailure(c.query("SELECT purge_outbox('30 days')")))).toBe(
      '42501',
    );
    expect(await asApp((c) => sqlStateOfFailure(c.query('DELETE FROM outbox_events')))).toBe(
      '42501',
    );
  });
});
