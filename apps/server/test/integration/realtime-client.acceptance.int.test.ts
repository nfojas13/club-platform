import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApiClient } from '../../../../packages/api-client/src/client.js';
import { createRealtime } from '../../../../packages/api-client/src/realtime.js';
import type { RealtimeStatus, SocketLike } from '../../../../packages/api-client/src/realtime.js';
import { PASSWORD, Stack, sleep, type Api } from './realtime-acceptance-harness.js';

/**
 * P1-21: the shared client (packages/api-client) against the real gateway, API and worker, with a
 * real sign-in and Node's own WebSocket. The import of packages/api-client is a lint exception for
 * this file only (docs/architecture/05, "Dependency rules").
 */

let stack: Stack;
let api: Api;
const stops: (() => void)[] = [];

beforeAll(async () => {
  stack = await Stack.start();
  api = await stack.startApi();
});
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
});
afterAll(async () => {
  await stack?.stop();
});

async function app(server: Api, keys?: string[], branchId: string | null = null) {
  const operator = await stack.operator(keys, branchId);
  let stored: string | undefined;
  let refreshes = 0;
  const client = createApiClient({
    baseUrl: `http://127.0.0.1:${server.port}/api/v1`,
    auth: {
      platform: 'mobile',
      tokenStore: {
        read: () => Promise.resolve(stored),
        write: (token) => {
          stored = token;
          refreshes += 1;
          return Promise.resolve();
        },
        clear: () => {
          stored = undefined;
          return Promise.resolve();
        },
      },
    },
  });
  await client.session.signIn({ username: operator.username, password: PASSWORD });
  const seen = {
    sockets: 0,
    sent: [] as string[],
    closes: [] as number[],
    events: [] as { type: string; branchId?: string; data: unknown }[],
    refused: [] as string[],
    statuses: [] as RealtimeStatus[],
    resyncs: 0,
  };
  const realtime = createRealtime({
    session: client.session,
    url: `ws://127.0.0.1:${server.port}/ws/v1/manager`,
    createSocket: (url) => {
      seen.sockets += 1;
      const socket = new WebSocket(url) as unknown as SocketLike;
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        seen.sent.push((JSON.parse(data) as { type: string }).type);
        send(data);
      };
      (socket as unknown as EventTarget).addEventListener('close', (event) =>
        seen.closes.push((event as unknown as { code: number }).code),
      );
      return socket;
    },
    onEvent: (event) => seen.events.push(event),
    onResync: () => (seen.resyncs += 1),
    onRefused: (refused) => seen.refused.push(...refused.map((r) => r.topic)),
    onStatus: (status) => seen.statuses.push(status),
  });
  stops.push(() => realtime.stop());
  return { ...operator, client, realtime, seen, refreshes: () => refreshes };
}

const until = (check: () => unknown, expected: unknown, timeout = 15_000) =>
  expect.poll(check, { timeout, interval: 50 }).toEqual(expected);

async function rename(server: Api, branchId: string, name: string) {
  const admin = await stack.signIn(server);
  const response = await stack.rest(server, admin.token, 'PATCH', `/branches/${branchId}`, {
    version: await stack.versionOf('branches', branchId),
    name,
  });
  expect(response.status).toBe(200);
}

describe('the shared client against the real gateway', () => {
  it('signs in, subscribes, gets branch.updated and reports a refused topic', async () => {
    const [mine, other] = [await stack.branch(), await stack.branch()];
    const a = await app(api, ['mobile.use', 'branches.view'], mine);
    a.realtime.setTopics([`branch:${mine}`, `branch:${other}`]);
    a.realtime.start();
    await until(() => a.realtime.status, 'open');
    expect(a.seen.resyncs).toBe(1);
    expect(a.seen.refused).toEqual([`branch:${other}`]);
    await rename(api, other, 'Not mine');
    await rename(api, mine, 'Mine');
    await until(() => a.seen.events.map((e) => e.branchId), [mine]);
    expect(a.seen.events[0]?.type).toBe('branch.updated');
    expect(a.seen.sockets).toBe(1);
  });

  it('changes the topics on an open connection and resyncs', async () => {
    const [one, two] = [await stack.branch(), await stack.branch()];
    const a = await app(api);
    a.realtime.setTopics([`branch:${one}`]);
    a.realtime.start();
    await until(() => a.realtime.status, 'open');
    a.realtime.setTopics([`branch:${two}`]);
    await until(() => a.seen.resyncs, 2);
    await rename(api, one, 'Old');
    await rename(api, two, 'New');
    await until(() => a.seen.events.map((e) => e.branchId), [two]);
  });

  it('renews the token on the same socket and keeps receiving past the first expiry', async () => {
    const short = await stack.startApi({ AUTH_ACCESS_TOKEN_TTL_SECONDS: '60' });
    const branchId = await stack.branch();
    const a = await app(short);
    a.realtime.setTopics([`branch:${branchId}`]);
    a.realtime.start();
    await until(() => a.realtime.status, 'open');
    const before = a.refreshes();
    await sleep(75_000);
    expect(a.refreshes()).toBeGreaterThan(before);
    expect(a.seen.sent.filter((t) => t === 'authenticate').length).toBeGreaterThanOrEqual(2);
    expect(a.seen.closes).toEqual([]);
    expect(a.seen.sockets).toBe(1);
    expect(a.realtime.status).toBe('open');
    await rename(short, branchId, 'Later');
    await until(() => a.seen.events.length, 1);
    a.realtime.stop();
    await short.close();
  }, 120_000);

  it('reconnects after a 1013 and after a server restart, resubscribes and resyncs', async () => {
    const branchId = await stack.branch();
    const first = await stack.startApi();
    const a = await app(first);
    a.realtime.setTopics([`branch:${branchId}`]);
    a.realtime.start();
    await until(() => a.realtime.status, 'open');

    await stack.q(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE application_name = 'club-server-listen' AND datname = $1`,
      [stack.sandbox.database],
    );
    await until(() => a.seen.closes[0], 1013);
    await until(() => a.seen.resyncs, 2);
    await rename(first, branchId, 'After loss');
    await until(() => a.seen.events.length, 1);

    const port = first.port;
    await first.close();
    await until(() => a.realtime.status !== 'open', true);
    expect(a.seen.closes).toContain(1001);
    const second = await stack.startApi({}, port);
    await until(() => a.realtime.status, 'open', 45_000);
    expect(a.seen.resyncs).toBeGreaterThanOrEqual(3);
    await rename(second, branchId, 'After restart');
    await until(() => a.seen.events.length, 2);
    a.realtime.stop();
    await second.close();
  }, 120_000);

  it('signs out and stops when an administrator ends its sessions', async () => {
    const a = await app(api);
    a.realtime.start();
    await until(() => a.realtime.status, 'open');
    const admin = await stack.signIn(api);
    const started = Date.now();
    await stack.rest(api, admin.token, 'DELETE', `/operators/${a.operatorId}/sessions`);
    await until(() => a.client.session.status, 'signed_out');
    expect(Date.now() - started).toBeLessThan(5_000);
    await until(() => a.realtime.status, 'stopped');
  });

  it('signs out and stops after the operator is disabled', async () => {
    const a = await app(api, ['mobile.use']);
    a.realtime.start();
    await until(() => a.realtime.status, 'open');
    await stack.q(`UPDATE operators SET status = 'disabled', version = version + 1 WHERE id = $1`, [
      a.operatorId,
    ]);
    await until(() => a.client.session.status, 'signed_out');
    await until(() => a.realtime.status, 'stopped');
  });

  it('reconnects after an assignment change and is told the old branch is refused', async () => {
    const [mine, other] = [await stack.branch(), await stack.branch()];
    const a = await app(api, ['mobile.use', 'branches.view'], mine);
    a.realtime.setTopics([`branch:${mine}`]);
    a.realtime.start();
    await until(() => a.realtime.status, 'open');
    const admin = await stack.signIn(api);
    const response = await stack.rest(
      api,
      admin.token,
      'PUT',
      `/operators/${a.operatorId}/assignments`,
      {
        version: await stack.versionOf('operators', a.operatorId),
        assignments: [{ permissionSetId: a.setId, branchId: other }],
      },
    );
    expect(response.status).toBe(200);
    await until(() => a.seen.refused, [`branch:${mine}`]);
    await until(() => a.realtime.status, 'open');
    expect(a.client.session.status).toBe('signed_in');
  });

  it('is told when access to a subscribed branch is taken away, and stays connected', async () => {
    const branchId = await stack.branch();
    const a = await app(api, ['mobile.use', 'branches.view']);
    a.realtime.setTopics([`branch:${branchId}`]);
    a.realtime.start();
    await until(() => a.realtime.status, 'open');
    await stack.q(
      `DELETE FROM permission_set_items WHERE permission_set_id = $1 AND permission_key = 'branches.view'`,
      [a.setId],
    );
    await until(() => a.seen.refused, [`branch:${branchId}`]);
    expect(a.realtime.status).toBe('open');
    expect(a.seen.sockets).toBe(1);
  });
});
