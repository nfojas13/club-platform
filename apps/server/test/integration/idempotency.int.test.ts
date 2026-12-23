import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/common/config/config.js';
import { ProblemException } from '../../src/common/errors/problem.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { ProblemFilter } from '../../src/common/errors/problem.filter.js';
import { Database, type Transaction } from '../../src/db/database.js';
import { DatabaseQueryError } from '../../src/db/errors.js';
import {
  IdempotencyResponseError,
  IdempotencyService,
  withIdempotency,
  type IdempotentResult,
} from '../../src/db/idempotency.js';
import {
  computeRequestHash,
  idempotencyScope,
  refuseToStore,
} from '../../src/db/idempotency-request.js';
import { captureLogger, validEnv } from '../helpers.js';
import type { ArgumentsHost } from '@nestjs/common';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

let sandbox: Sandbox;
const opened: Database[] = [];
const hmacKey = new Uint8Array(32).fill(3);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

beforeAll(async () => {
  sandbox = await Sandbox.create();
  // The real migrations (idempotency_keys, purge function) plus tables the operations use.
  await sandbox.migrate(defaultMigrationsDir());
  await sandbox.as(sandbox.superUrl(), async (c) => {
    await c.query(`CREATE TABLE effects (id serial PRIMARY KEY, label text NOT NULL)`);
    await c.query(`CREATE TABLE rowlocks (id int PRIMARY KEY)`);
    await c.query(`INSERT INTO rowlocks VALUES (1), (2), (3)`);
    await c.query(`GRANT SELECT, INSERT ON effects TO ${sandbox.appRole}`);
    await c.query(`GRANT SELECT, UPDATE ON rowlocks TO ${sandbox.appRole}`);
    await c.query(`GRANT USAGE ON SEQUENCE effects_id_seq TO ${sandbox.appRole}`);
  });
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
  return { db, svc: new IdempotencyService(db, logger), capture };
}

const effects = (label?: string) =>
  sandbox.as(
    sandbox.superUrl(),
    async (c) =>
      (
        await rowsOf(
          c,
          label === undefined
            ? 'SELECT count(*)::int AS n FROM effects'
            : 'SELECT count(*)::int AS n FROM effects WHERE label = $1',
          label === undefined ? [] : [label],
        )
      )[0]?.n as number,
  );

const params = (actor: string, key: string, body: unknown = { a: 1 }, route = '/api/v1/things') => {
  const scope = idempotencyScope({
    actor: { type: 'operator', id: actor },
    method: 'POST',
    routeTemplate: route,
  });
  return { scope, key, requestHash: computeRequestHash(hmacKey, { scope, body }) };
};

const insertEffect =
  (label: string, result: IdempotentResult = { status: 201, body: { ok: true, label } }) =>
  async (tx: Transaction) => {
    await tx.db.execute(sql`INSERT INTO effects (label) VALUES (${label})`);
    return result;
  };

const ONLY_TS = [
  'account',
  'cardNumber',
  'email',
  'gcashNumber',
  'iban',
  'mobile',
  'msisdn',
  'pan',
  'pass',
  'phone',
  'pw',
  'recoveryCode',
  'sessionId',
  'signature',
  'totpSeed',
  'verificationCode',
  'wallet',
];
const ONLY_DB = ['authorizationStatus', 'hashType', 'hashtag', 'tokenStatus'];

/** A promise that the test resolves by hand: a deterministic sync point instead of a sleep. */
function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

describe('idempotency against real PostgreSQL', () => {
  it('20 simultaneous requests with one key run the operation exactly once, on a pool of 3', async () => {
    const { svc } = open({ DB_POOL_MAX: '3' });
    const p = params('op-1', uuid(1));
    let runs = 0;
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        svc.run(p, async (tx) => {
          runs++;
          await new Promise((r) => setTimeout(r, 50));
          return insertEffect('concurrent')(tx);
        }),
      ),
    );
    expect(runs).toBe(1);
    expect(await effects('concurrent')).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    for (const r of results) {
      expect(r.status).toBe(201);
      expect(r.body).toEqual(results[0]?.body);
    }
  });

  it('same-key waiters do not hold connections: another key finishes while five wait (pool of 3)', async () => {
    const { svc, db } = open({ DB_POOL_MAX: '3' });
    const slowKey = params('op-1', uuid(20));
    const started = gate();
    const release = gate();
    let slowDone = false;
    const slow = Array.from({ length: 5 }, () =>
      svc.run(slowKey, async (tx) => {
        started.open();
        await release.opened;
        return insertEffect('single-flight')(tx);
      }),
    ).map((p) =>
      p.then((r) => {
        slowDone = true;
        return r;
      }),
    );
    await started.opened;
    // The five requests hold one connection in all; this one needs a free one at once.
    const other = await svc.run(params('op-2', uuid(21)), insertEffect('single-flight-other'));
    expect(other.replayed).toBe(false);
    expect(slowDone).toBe(false);
    release.open();
    const results = await Promise.all(slow);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await effects('single-flight')).toBe(1);
    void db;
  });

  it('a repeat returns the identical stored status and body without running the operation', async () => {
    const { svc } = open();
    const p = params('op-1', uuid(2));
    const first = await svc.run(
      p,
      insertEffect('repeat', { status: 202, body: { b: 2, a: [1, { z: 1 }] } }),
    );
    let ran = false;
    const second = await svc.run(p, () => {
      ran = true;
      return Promise.resolve({ status: 200, body: {} });
    });
    expect(ran).toBe(false);
    expect(second).toEqual({ status: 202, body: first.body, replayed: true });
    expect(JSON.stringify(second.body)).toBe(JSON.stringify(first.body));
    expect(await effects('repeat')).toBe(1);
  });

  it('a 204 with no body is stored as null and replayed as null', async () => {
    const { svc } = open();
    const p = params('op-1', uuid(14));
    const first = await svc.run(p, insertEffect('nobody', { status: 204 }));
    const again = await svc.run(p, insertEffect('nobody', { status: 204 }));
    expect(first).toEqual({ status: 204, body: null, replayed: false });
    expect(again).toEqual({ status: 204, body: null, replayed: true });
    expect(await effects('nobody')).toBe(1);
  });

  it('a changed body with the same key gets 422 idempotency_key_reused and does nothing', async () => {
    const { svc } = open();
    await svc.run(params('op-1', uuid(3), { a: 1 }), insertEffect('reused'));
    const err = await svc
      .run(params('op-1', uuid(3), { a: 2 }), insertEffect('reused-2'))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProblemException);
    expect((err as ProblemException).getStatus()).toBe(422);
    expect((err as ProblemException).code).toBe('idempotency_key_reused');
    expect(await effects('reused-2')).toBe(0);
  });

  it('keys are separate per actor and per route; /x and /x/ and /X are one route', async () => {
    const { svc } = open();
    const key = uuid(4);
    await svc.run(params('op-1', key), insertEffect('sep'));
    const other = await svc.run(params('op-2', key), insertEffect('sep'));
    const route = await svc.run(
      params('op-1', key, { a: 1 }, '/api/v1/others'),
      insertEffect('sep'),
    );
    expect(other.replayed).toBe(false);
    expect(route.replayed).toBe(false);
    expect(await effects('sep')).toBe(3);
    // The same matched route however the URL was typed: one execution.
    const again = await Promise.all(
      ['/x', '/x/', '/X'].map(() =>
        svc.run(params('op-9', uuid(15), { a: 1 }, '/api/v1/x'), insertEffect('same-route')),
      ),
    );
    expect(again.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await effects('same-route')).toBe(1);
  });

  it('a failed operation rolls back, stores no key, and can be retried with the same key', async () => {
    const { svc } = open();
    const p = params('op-1', uuid(5));
    await expect(
      svc.run(p, async (tx) => {
        await insertEffect('failed')(tx);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await effects('failed')).toBe(0);
    const retry = await svc.run(p, insertEffect('failed'));
    expect(retry.replayed).toBe(false);
    expect(await effects('failed')).toBe(1);
  });

  it('a response over the size cap is refused clearly and the operation is rolled back', async () => {
    const { svc } = open();
    // JSON text is below 256 kB but its jsonb text (spaces after , and :) is above: the exact check matters.
    const body = Array.from({ length: 140_000 }, () => 1);
    const err = await svc
      .run(params('op-1', uuid(6)), insertEffect('big', { status: 200, body }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IdempotencyResponseError);
    expect((err as IdempotencyResponseError).reason).toBe('too_large');
    expect((err as Error).message).not.toMatch(/idempotency_keys|constraint|SQLSTATE/);
    expect(await effects('big')).toBe(0);
    const ok = await svc.run(
      params('op-1', uuid(6)),
      insertEffect('big', { status: 200, body: [1] }),
    );
    expect(ok.replayed).toBe(false);
  });

  it.each([
    ['a secret-looking key', { status: 200, body: { accessToken: 'x' } }, 'secret_key'],
    ['a credential-shaped value', { status: 200, body: { note: 'a'.repeat(40) } }, 'secret_value'],
    ['a real NUL character', { status: 200, body: { note: 'a\u0000b' } }, 'not_storable'],
    ['a lone surrogate', { status: 200, body: { note: 'a\uD800b' } }, 'not_storable'],
    ['a status of 500', { status: 500, body: {} }, 'bad_status'],
  ] as const)('refuses to store %s and rolls the operation back', async (name, result, reason) => {
    const { svc } = open();
    const key = uuid(100 + name.length);
    const err = await svc
      .run(params('op-refuse', key), insertEffect(`refuse-${name}`, result))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IdempotencyResponseError);
    expect((err as IdempotencyResponseError).reason).toBe(reason);
    expect(await effects(`refuse-${name}`)).toBe(0);
  });

  it('stores a string that only contains the characters backslash-u-0000', async () => {
    const { svc } = open();
    const p = params('op-1', uuid(16));
    const first = await svc.run(
      p,
      insertEffect('literal', { status: 200, body: { n: 'a\\u0000b' } }),
    );
    const again = await svc.run(p, insertEffect('literal'));
    expect(again).toMatchObject({ replayed: true, body: { n: 'a\\u0000b' } });
    expect(first.body).toEqual({ n: 'a\\u0000b' });
  });

  it('stores only the request HMAC and the response, and the app role cannot update or delete keys', async () => {
    const { svc } = open();
    const p = params('op-1', uuid(10), { note: 'private-request-text' });
    await svc.run(p, insertEffect('stored'));
    const rows = await sandbox.as(sandbox.superUrl(), (c) =>
      rowsOf(c, 'SELECT * FROM idempotency_keys WHERE key = $1', [uuid(10)]),
    );
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('private-request-text');
    expect(rows[0]?.request_hash).toBe(p.requestHash);
    for (const stmt of [
      'DELETE FROM idempotency_keys',
      'UPDATE idempotency_keys SET response_status = 200',
    ]) {
      expect(await sqlStateOfFailure(sandbox.as(sandbox.appUrl(), (c) => c.query(stmt)))).toBe(
        '42501',
      );
    }
  });

  it('a request in another process that waits too long for the advisory lock gets 409, with no database detail', async () => {
    const holder = open();
    const waiter = open();
    const p = params('op-1', uuid(11));
    const holding = gate();
    const release = gate();
    const slow = holder.svc.run(p, async (tx) => {
      holding.open();
      await release.opened;
      return insertEffect('slow')(tx);
    });
    await holding.opened; // the advisory lock is held from here on
    const err = await withIdempotency(waiter.db, p, insertEffect('slow'), {
      lockWaitMs: 200,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProblemException);
    expect((err as ProblemException).getStatus()).toBe(409);
    expect((err as ProblemException).code).toBe('idempotency_request_in_progress');
    expect(JSON.stringify(err)).not.toMatch(/SELECT|idempotency_keys|advisory|55P03/);
    release.open();
    await slow;
    expect(await effects('slow')).toBe(1);
    // The waiter can now try again and gets the stored response.
    expect((await waiter.svc.run(p, insertEffect('slow'))).replayed).toBe(true);
  });

  it('a request in this process that waits too long for the same key gets 409 too', async () => {
    const { db, svc } = open();
    const p = params('op-1', uuid(17));
    const holding = gate();
    const release = gate();
    const slow = svc.run(p, async (tx) => {
      holding.open();
      await release.opened;
      return insertEffect('slow-local')(tx);
    });
    await holding.opened;
    const err = await withIdempotency(db, p, insertEffect('slow-local'), { waitMs: 100 }).catch(
      (e: unknown) => e,
    );
    expect((err as ProblemException).code).toBe('idempotency_request_in_progress');
    release.open();
    await slow;
  });

  it('a lock timeout inside the operation is not turned into 409 and rolls everything back', async () => {
    const { svc } = open({ DB_LOCK_TIMEOUT_MS: '300' });
    const blocker = await sandbox.superClient();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM rowlocks WHERE id = 3 FOR UPDATE');
      const err = await svc
        .run(params('op-1', uuid(18)), async (tx) => {
          await insertEffect('own-timeout')(tx);
          await tx.db.execute(sql`SELECT id FROM rowlocks WHERE id = 3 FOR UPDATE`);
          return { status: 200, body: {} };
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DatabaseQueryError);
      expect((err as DatabaseQueryError).code).toBe('55P03');
      expect(err).not.toBeInstanceOf(ProblemException);
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
    }
    expect(await effects('own-timeout')).toBe(0);
  });

  it('after a deadlock the whole idempotent operation runs again and takes effect once', async () => {
    const { db, capture } = open();
    let arrived = 0;
    const bothHoldFirst = gate();
    const runs = { a: 0, b: 0 };
    const lock = (tx: Transaction, id: number) =>
      tx.db.execute(sql`SELECT id FROM rowlocks WHERE id = ${id} FOR UPDATE`);
    const start = (name: 'a' | 'b', first: number, second: number, key: string) =>
      withIdempotency(db, params(`op-${name}`, key), async (tx) => {
        runs[name] += 1;
        await lock(tx, first);
        if (runs[name] === 1) {
          if (++arrived >= 2) bothHoldFirst.open();
          await bothHoldFirst.opened;
        }
        await lock(tx, second);
        return insertEffect(`deadlock-${name}`)(tx);
      });
    const [a, b] = await Promise.all([start('a', 1, 2, uuid(30)), start('b', 2, 1, uuid(31))]);
    expect(runs.a + runs.b).toBe(3);
    expect(a.replayed || b.replayed).toBe(false);
    expect(capture.text).toContain('"sqlState":"40P01"');
    expect(await effects('deadlock-a')).toBe(1);
    expect(await effects('deadlock-b')).toBe(1);
    const keys = await sandbox.as(sandbox.superUrl(), (c) =>
      rowsOf(c, 'SELECT count(*)::int AS n FROM idempotency_keys WHERE key = ANY($1)', [
        [uuid(30), uuid(31)],
      ]),
    );
    expect(keys[0]?.n).toBe(2);
  });

  it('a key replays at 23h59, still replays at 24h01 until the purge runs, then the operation runs again', async () => {
    const { svc } = open();
    const young = params('op-age', uuid(40));
    const old = params('op-age', uuid(41));
    await svc.run(young, insertEffect('age-young'));
    await svc.run(old, insertEffect('age-old'));
    const backdate = (key: string, interval: string) =>
      sandbox.as(sandbox.superUrl(), (c) =>
        c.query(
          `UPDATE idempotency_keys SET created_at = now() - interval '${interval}' WHERE key = $1`,
          [key],
        ),
      );
    await backdate(uuid(40), '23 hours 59 minutes');
    await backdate(uuid(41), '24 hours 1 minute');
    expect((await svc.run(young, insertEffect('age-young'))).replayed).toBe(true);
    // Expiry is by purge: the row is still there, so it still answers, and nothing runs twice.
    expect((await svc.run(old, insertEffect('age-old'))).replayed).toBe(true);
    expect(await svc.purge()).toBeGreaterThanOrEqual(1);
    expect((await svc.run(young, insertEffect('age-young'))).replayed).toBe(true);
    expect((await svc.run(old, insertEffect('age-old'))).replayed).toBe(false);
    expect(await effects('age-young')).toBe(1);
    expect(await effects('age-old')).toBe(2);
  });

  it('purge keeps keys younger than 24 hours and removes older ones', async () => {
    const { svc } = open();
    await svc.run(params('op-purge', uuid(12)), insertEffect('purge-new'));
    await svc.run(params('op-purge', uuid(13)), insertEffect('purge-old'));
    await sandbox.as(sandbox.superUrl(), async (c) => {
      await c.query(
        `UPDATE idempotency_keys SET created_at = now() - interval '25 hours' WHERE key = $1`,
        [uuid(13)],
      );
    });
    expect(await svc.purge()).toBe(1);
    const left = await sandbox.as(sandbox.superUrl(), (c) =>
      rowsOf(c, "SELECT key FROM idempotency_keys WHERE scope LIKE 'operator:op-purge:%'"),
    );
    expect(left.map((r) => r.key)).toEqual([uuid(12)]);
    expect(await svc.purge()).toBe(0);
  });

  it('a different actor with the same key is not blocked while the first one runs', async () => {
    const { svc } = open();
    const holding = gate();
    const release = gate();
    const slow = svc.run(params('actor-a', uuid(50)), async (tx) => {
      holding.open();
      await release.opened;
      return insertEffect('actor-a')(tx);
    });
    await holding.opened;
    const other = await svc.run(params('actor-b', uuid(50)), insertEffect('actor-b'));
    expect(other.replayed).toBe(false);
    release.open();
    await slow;
  });

  it('two Database pools with the same key run the operation once', async () => {
    const one = open();
    const two = open();
    const p = params('op-1', uuid(51));
    let runs = 0;
    const op = async (tx: Transaction) => {
      runs++;
      await new Promise((r) => setTimeout(r, 100));
      return insertEffect('two-pools')(tx);
    };
    const results = await Promise.all([one.svc.run(p, op), two.svc.run(p, op)]);
    expect(runs).toBe(1);
    expect(results.filter((r) => r.replayed)).toHaveLength(1);
    expect(await effects('two-pools')).toBe(1);
  });

  it('leaves lock_timeout as it was on a pooled connection after commit, rollback and a 409', async () => {
    // One connection, so every call below uses the same session.
    const { db, svc } = open({ DB_POOL_MAX: '1', DB_LOCK_TIMEOUT_MS: '7000' });
    const show = () =>
      db.withTransaction({ isolation: 'read committed' }, async (tx) => {
        const r = await tx.db.execute<{ lock_timeout: string }>(sql`SHOW lock_timeout`);
        return r.rows[0]?.lock_timeout;
      });
    const before = await show();
    expect(before).toBe('7s');
    await svc.run(params('op-1', uuid(52)), insertEffect('lt-commit'));
    expect(await show()).toBe(before);
    await svc
      .run(params('op-1', uuid(53)), () => Promise.reject(new Error('boom')))
      .catch(() => undefined);
    expect(await show()).toBe(before);
    await svc.run(params('op-1', uuid(54)), () =>
      Promise.resolve({ status: 200, body: { a: 'x'.repeat(0) } }),
    );
    expect(await show()).toBe(before);
  });

  it('200 simultaneous same-key requests in one process use one connection; the extras get 409 with Retry-After', async () => {
    const { svc } = open({ DB_POOL_MAX: '3' });
    const p = params('op-1', uuid(55));
    const holding = gate();
    const release = gate();
    const all = Array.from({ length: 200 }, () =>
      svc
        .run(p, async (tx) => {
          holding.open();
          await release.opened;
          return insertEffect('flood')(tx);
        })
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
    );
    await holding.opened;
    expect(await sandbox.connections(sandbox.appRole)).toBe(1);
    release.open();
    const results = await Promise.all(all);
    const done = results.filter((r) => r.ok);
    const refused = results.filter((r) => !r.ok);
    // One runs, MAX_WAITERS_PER_KEY (32) wait and replay, the rest are refused at once.
    expect(done).toHaveLength(33);
    expect(refused).toHaveLength(167);
    for (const r of refused) {
      const error = (r as { error: unknown }).error;
      expect(error).toBeInstanceOf(ProblemException);
      expect((error as ProblemException).code).toBe('idempotency_request_in_progress');
    }
    expect(await effects('flood')).toBe(1);
    // The problem filter answers 409 with Retry-After: 1.
    const headers: Record<string, string> = {};
    let status = 0;
    const res = {
      headersSent: false,
      status: (c: number) => ((status = c), res),
      setHeader: (n: string, v: string) => ((headers[n] = v), res),
      send: () => undefined,
      end: () => undefined,
    };
    const host = {
      switchToHttp: () => ({
        getResponse: () => res,
        getRequest: () => ({ method: 'POST', path: '/x' }),
      }),
    } as unknown as ArgumentsHost;
    new ProblemFilter(captureLogger().logger).catch((refused[0] as { error: unknown }).error, host);
    expect(status).toBe(409);
    expect(headers['Retry-After']).toBe('1');
  });

  it('the TS key rules and club_audit_changes_ok_3 differ only in the documented ways', async () => {
    const keys = [
      'passwordHash',
      'password',
      'accessToken',
      'token',
      'hash',
      'pin',
      'otp',
      'jwt',
      'apiKey',
      'authorization',
      'cookie',
      'bearer',
      'signature',
      'privateKey',
      'recoveryCode',
      'cvv',
      'tokenCount',
      'passwordChangedAt',
      'mustChangePassword',
      'footprint',
      'id',
      'status',
      'hashtag',
      'authorizationStatus',
      'tokenStatus',
      'hashType',
      'email',
      'phone',
      'msisdn',
      'mobile',
      'wallet',
      'iban',
      'cardNumber',
      'pan',
      'sessionId',
      'pw',
      'pass',
      'verificationCode',
      'totpSeed',
      'gcashNumber',
      'account',
      'accountId',
    ];
    const tsRefuses = (k: string) => refuseToStore({ [k]: 'paid' }) !== undefined;
    const dbRefuses = (k: string) =>
      sandbox.as(sandbox.superUrl(), async (c) => {
        const r = await rowsOf(
          c,
          'SELECT club_audit_changes_ok_3(jsonb_build_object($1::text, $2::text)) AS ok',
          [k, 'paid'],
        );
        return r[0]?.ok === false;
      });
    const onlyTs: string[] = [];
    const onlyDb: string[] = [];
    for (const k of keys) {
      const [t, d] = [tsRefuses(k), await dbRefuses(k)];
      if (t && !d) onlyTs.push(k);
      if (d && !t) onlyDb.push(k);
    }
    // TS is stricter for payment and personal data the audit rule does not know:
    expect(onlyTs.sort()).toEqual(ONLY_TS);
    // The audit rule matches substrings and also status fields; TS allows these on purpose:
    expect(onlyDb.sort()).toEqual(ONLY_DB);
  });
});
