import { randomUUID } from 'node:crypto';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client, Stack, sleep, type Api, type SignedIn } from './realtime-acceptance-harness.js';

/**
 * P1-37: "A database query that never answers cannot use up the server's connections (client-side
 * query timeout or TCP keepalive on the pool; the gateway's held reads stay below the pool size)".
 * The whole API runs behind a relay that drops what PostgreSQL answers, so none of PostgreSQL's
 * own timeouts can help the server. Spec rule 11 (lost connections, double submits).
 */

const POOL = 5;

/** A relay that can lose answers. A connection that lost one is dead for good. */
async function lossyProxy(targetPort: number) {
  const sockets = new Set<Socket>();
  let all = false;
  /** Lose the answers of each connection from the moment it sends this text. */
  let marker: string | undefined;
  let loseCommitAfter: string | undefined;
  let lost = 0;
  const server = createServer((client) => {
    const upstream = connect(targetPort, '127.0.0.1');
    let dead = false;
    let armed = false;
    const die = () => {
      if (!dead) lost += 1;
      dead = true;
    };
    client.on('data', (chunk) => {
      const text = chunk.toString('latin1');
      if (marker !== undefined && text.includes(marker)) die();
      if (loseCommitAfter !== undefined && text.toLowerCase().includes(loseCommitAfter)) {
        armed = true;
      } else if (armed && text.includes('COMMIT')) {
        // PostgreSQL gets the COMMIT; only its answer is lost.
        loseCommitAfter = undefined;
        armed = false;
        die();
      }
      upstream.write(chunk);
    });
    upstream.on('data', (chunk) => {
      if (all) die();
      if (!dead) client.write(chunk);
    });
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(from);
      from.on('error', () => undefined);
      from.on('close', () => {
        sockets.delete(from);
        to.destroy();
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    get lost() {
      return lost;
    },
    loseAll(value: boolean) {
      all = value;
    },
    loseFrom(text: string | undefined) {
      marker = text;
    },
    loseCommitOfNextStoredKey() {
      loseCommitAfter = 'insert into idempotency_keys';
    },
    reset() {
      all = false;
      marker = undefined;
      loseCommitAfter = undefined;
      lost = 0;
    },
    async close() {
      sockets.forEach((s) => s.destroy());
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

let stack: Stack;
let proxy: Awaited<ReturnType<typeof lossyProxy>>;
let api: Api;
let owner: SignedIn;

beforeAll(async () => {
  stack = await Stack.start({ worker: false });
  const url = new URL(stack.sandbox.appUrl());
  proxy = await lossyProxy(Number(url.port));
  url.port = String(proxy.port);
  api = await stack.startApi({
    DATABASE_URL: url.toString(),
    DB_POOL_MAX: String(POOL),
    DB_STATEMENT_TIMEOUT_MS: '1000',
    DB_CONNECT_TIMEOUT_MS: '2000',
  });
  owner = await stack.signIn(api);
});
beforeEach(async () => {
  await Client.closeAll();
  proxy.reset();
});
afterAll(async () => {
  proxy?.reset();
  await stack?.stop();
  await proxy?.close();
});

const list = () => stack.rest(api, owner.token, 'GET', '/operators');
const listStatus = async () => {
  const res = await list();
  await res.text();
  return res.status;
};
const many = (n: number) => Promise.all(Array.from({ length: n }, listStatus));

/** The socket side is back (its listening connection reconnects with a backoff). */
async function gatewayReady(): Promise<void> {
  const until = Date.now() + 30_000;
  for (;;) {
    const probe = await Client.open(api.port);
    const answer = await probe.authenticate(owner.token).catch(() => undefined);
    probe.socket.terminate();
    if (answer?.type === 'connection.authenticated') return;
    expect(Date.now(), 'the gateway did not recover').toBeLessThan(until);
    await sleep(500);
  }
}

describe('P1-37: a database that stops answering', () => {
  it('rule-11 all requests fail in bounded time and the pool is whole again afterwards', async () => {
    expect(await many(POOL)).toEqual(Array(POOL).fill(200));
    proxy.loseAll(true);
    const startedAt = Date.now();
    const during = await many(POOL * 3);
    // statement_timeout (1 s) + margin (5 s), with room for waiting for a connection.
    expect(Date.now() - startedAt).toBeLessThan(20_000);
    expect(during.filter((s) => s < 500)).toEqual([]);
    expect(proxy.lost).toBeGreaterThanOrEqual(POOL);
    proxy.loseAll(false);
    // Twice the pool, one after another and together: no connection stayed behind.
    for (let i = 0; i < POOL * 2; i++) expect(await listStatus()).toBe(200);
    expect(await many(POOL)).toEqual(Array(POOL).fill(200));
  });

  it.each([
    { read: 'access reads of authentications', marker: 'operator_assignments', step: 'auth' },
    {
      read: 'branch lookups of subscriptions',
      marker: 'FROM branches WHERE id = ANY',
      step: 'sub',
    },
  ])(
    'rule-11 hung gateway $read hold fewer connections than the pool, and HTTP goes on',
    async ({ marker, step }) => {
      await gatewayReady();
      const branch = await stack.branch();
      const users: SignedIn[] = [];
      for (let i = 0; i < 8; i++) users.push(await stack.signIn(api));
      const sockets: Client[] = [];
      for (const user of users) {
        sockets.push(
          step === 'sub' ? await stack.connect(api, user.token) : await Client.open(api.port),
        );
      }
      proxy.loseFrom(marker);
      sockets.forEach((socket, i) =>
        socket.send(
          step === 'sub'
            ? { type: 'subscribe', requestId: randomUUID(), topics: [`branch:${branch}`] }
            : { type: 'authenticate', accessToken: users[i]!.token },
        ),
      );
      // Longer than the wait for a connection, shorter than the client's query timeout.
      await sleep(3_000);
      const held = proxy.lost;
      proxy.loseFrom(undefined);
      expect(held).toBeGreaterThan(0);
      expect(held).toBeLessThan(POOL);
      // The hung reads still hold their connections now; other work must not wait for them.
      const startedAt = Date.now();
      const statuses = await many(4);
      const errors = api.capture.lines.filter((l) => l.level === 'error' || l.level === 'warn');
      expect(statuses, JSON.stringify(errors.slice(-6))).toEqual([200, 200, 200, 200]);
      expect(Date.now() - startedAt).toBeLessThan(2_500);
      // After the client's query timeout everything is normal again, the socket included.
      await sleep(5_000);
      await Client.closeAll();
      await gatewayReady();
      const again = await stack.subscribed(api, owner.token, branch);
      expect(again.closeCode).toBeUndefined();
      expect(await many(POOL)).toEqual(Array(POOL).fill(200));
    },
  );

  it('rule-11 a lost COMMIT answer: the same key then returns the create that was saved', async () => {
    const body = {
      username: 'lost.commit',
      displayName: 'Lost Commit',
      temporaryPassword: `Canary-${randomUUID()}`,
    };
    const headers = { 'idempotency-key': randomUUID() };
    const create = () => stack.rest(api, owner.token, 'POST', '/operators', body, headers);
    proxy.loseCommitOfNextStoredKey();
    const first = await create();
    await first.text();
    expect(proxy.lost).toBe(1);
    expect(first.status).toBeGreaterThanOrEqual(500);
    const retry = await create();
    const text = await retry.text();
    expect(retry.status, text).toBe(201);
    expect(JSON.parse(text)).toMatchObject({ username: body.username });
    expect(text).not.toContain(body.temporaryPassword);
    expect(
      await stack.q('SELECT 1 FROM operators WHERE username = $1', [body.username]),
    ).toHaveLength(1);
    expect(api.capture.text).not.toContain(body.temporaryPassword);
  });
});
