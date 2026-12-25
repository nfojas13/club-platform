import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { MANAGER_SOCKET_PATH } from '@club/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runApi, runWorker, type RunningApi, type RunningWorker } from '../../src/bootstrap/run.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { AccessTokenService } from '../../src/modules/auth/index.js';
import { freePort, validEnv } from '../helpers.js';
import { SocketClient } from '../socket-client.js';
import { Sandbox, rowsOf } from './sandbox.js';

/**
 * P1-21: the manager socket with the API and the worker as they are started in production, against
 * real PostgreSQL (ADR 0019).
 */

const ORIGIN = 'https://manager.example.com';
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$c29tZWhhc2hzb21laGFzaHNvbWVoYXNoc29tZQ';

let sandbox: Sandbox;
let api: RunningApi;
let worker: RunningWorker;
let ownerSetId: string;
let counter = 0;

const q = (text: string, values?: unknown[]) =>
  sandbox.as(sandbox.superUrl(), (c) => rowsOf(c, text, values));
const insert = async (text: string, values?: unknown[]) =>
  (await q(`${text} RETURNING id`, values))[0]?.id as string;

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  const env = {
    ...validEnv,
    DATABASE_URL: sandbox.appUrl(),
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    API_PORT: String(await freePort()),
    INTERNAL_PORT: String(await freePort()),
    IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
    AUTH_JWT_SIGNING_KEY: randomBytes(32).toString('base64'),
    AUTH_IDENTIFIER_HMAC_KEY: randomBytes(32).toString('base64'),
    AUTH_ARGON2_MEMORY_KIB: '19456',
    AUTH_ARGON2_TIME_COST: '2',
    AUTH_ALLOWED_ORIGINS: ORIGIN,
  };
  const proc = { on: () => undefined, exit: () => undefined };
  api = (await runApi({ env, proc, withDatabase: true, withAuth: true })) as RunningApi;
  worker = (await runWorker({ env, proc, withDatabase: true })) as RunningWorker;
  await q("INSERT INTO organization (id, name) VALUES (uuidv7(), 'Pixel Arena')");
  ownerSetId = (await q("SELECT id FROM permission_sets WHERE system_key = 'owner'"))[0]
    ?.id as string;
});
afterAll(async () => {
  await worker?.app.close();
  await api?.app.close();
  await api?.internalApp.close();
  await sandbox?.destroy();
});

const mkBranch = () => {
  const code = `R${++counter}`;
  return insert('INSERT INTO branches (id, code, name) VALUES (uuidv7(), $1, $1)', [code]);
};

/** An operator with a session, holding `keys` in `branchId`, or the owner set without them. */
async function signIn(keys?: string[], branchId: string | null = null) {
  const name = `user${++counter}`;
  const operatorId = await insert(
    `INSERT INTO operators (id, username, display_name, password_hash, must_change_password)
     VALUES (uuidv7(), $1, $1, $2, false)`,
    [name, HASH],
  );
  let setId = ownerSetId;
  if (keys !== undefined) {
    setId = await insert('INSERT INTO permission_sets (id, name) VALUES (uuidv7(), $1)', [name]);
    for (const key of keys) {
      await q(
        'INSERT INTO permission_set_items (permission_set_id, permission_key) VALUES ($1, $2)',
        [setId, key],
      );
    }
  }
  await q(
    'INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id) VALUES (uuidv7(), $1, $2, $3)',
    [operatorId, setId, branchId],
  );
  const sessionId = await insert(
    `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at,
                                    last_used_at, expires_at, absolute_expires_at)
     VALUES (uuidv7(), $1, 'manager_web', $2, now(), now(), now() + interval '7 days',
             now() + interval '30 days')`,
    [operatorId, createHash('sha256').update(randomUUID()).digest('hex')],
  );
  const av = (await q('SELECT auth_version FROM operators WHERE id = $1', [operatorId]))[0]
    ?.auth_version as number;
  const { token } = api.app
    .get(AccessTokenService, { strict: false })
    .sign({ sub: operatorId, sid: sessionId, av }, new Date());
  return { operatorId, sessionId, setId, token };
}

async function connect(token: string) {
  const client = await SocketClient.open(api.port, { origin: ORIGIN });
  expect((await client.authenticate(token)).type).toBe('connection.authenticated');
  return client;
}

async function subscribed(token: string, ...branchIds: string[]) {
  const client = await connect(token);
  const topics = branchIds.map((id) => `branch:${id}`);
  expect((await client.subscribe(randomUUID(), topics)).data).toMatchObject({
    topics,
    refused: [],
  });
  return client;
}

async function patchBranch(token: string, branchId: string, body: unknown) {
  return fetch(`http://127.0.0.1:${api.port}/api/v1/branches/${branchId}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const eventsFor = (branchId: string) =>
  q(
    `SELECT e.payload, d.consumer FROM outbox_events e JOIN outbox_deliveries d ON d.event_id = e.id
     WHERE e.aggregate_id = $1`,
    [branchId],
  );

describe('outbox events', () => {
  it('reach the subscribers of the branch after an update and an archive', async () => {
    const [branchId, otherId] = [await mkBranch(), await mkBranch()];
    const owner = await signIn();
    const client = await subscribed(owner.token, branchId);
    const elsewhere = await subscribed(owner.token, otherId);

    // A refused change publishes nothing.
    expect((await patchBranch(owner.token, branchId, { version: 99, name: 'No' })).status).toBe(
      409,
    );
    expect(await eventsFor(branchId)).toEqual([]);

    expect((await patchBranch(owner.token, branchId, { version: 1, name: 'New' })).status).toBe(
      200,
    );
    const updated = await client.next(10_000);
    expect(updated).toMatchObject({
      type: 'branch.updated',
      branchId,
      data: { branchId, version: 2 },
    });
    expect(await eventsFor(branchId)).toEqual([
      { payload: { branchId, version: 2 }, consumer: 'realtime' },
    ]);

    const archived = await fetch(
      `http://127.0.0.1:${api.port}/api/v1/branches/${branchId}/archive`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${owner.token}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({ version: 2 }),
      },
    );
    expect(archived.status).toBe(200);
    expect((await client.next(10_000)).data).toEqual({ branchId, version: 3 });
    elsewhere.send({ type: 'heartbeat' });
    expect((await elsewhere.next()).type).toBe('connection.heartbeat');
  });
});

describe('permissions', () => {
  it('subscribes only where the operator holds branches.view, and to branches that exist', async () => {
    const [mine, other] = [await mkBranch(), await mkBranch()];
    const limited = await signIn(['branches.view'], mine);
    const none = await signIn(['mobile.use']);
    const owner = await signIn();
    const unknown = randomUUID();
    const ask = async (token: string, ...ids: string[]) =>
      (
        await (
          await connect(token)
        ).subscribe(
          randomUUID(),
          ids.map((id) => `branch:${id}`),
        )
      ).data.topics;
    expect(await ask(limited.token, mine, other, unknown)).toEqual([`branch:${mine}`]);
    expect(await ask(none.token, mine)).toEqual([]);
    expect(await ask(owner.token, unknown, other)).toEqual([`branch:${other}`]);
  });

  it('ends a subscription when the permission is removed', async () => {
    const branchId = await mkBranch();
    const operator = await signIn(['branches.view']);
    const client = await subscribed(operator.token, branchId);
    await q('DELETE FROM permission_set_items WHERE permission_set_id = $1', [operator.setId]);
    const dropped = await client.next(5_000);
    expect(dropped.data).toEqual({
      topics: [],
      refused: [{ topic: `branch:${branchId}`, code: 'topic_unavailable' }],
    });
  });
});

describe('revocation', () => {
  async function closedWithin5s(client: SocketClient, started: number) {
    expect(await client.closed).toBe(4401);
    expect(Date.now() - started).toBeLessThan(5_000);
  }

  it('closes the socket of a revoked session, with the reason, within 5 seconds', async () => {
    const operator = await signIn(['branches.view']);
    const bystander = await signIn(['branches.view']);
    const client = await connect(operator.token);
    const other = await connect(bystander.token);
    const started = Date.now();
    await q(
      `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_operator'
       WHERE id = $1`,
      [operator.sessionId],
    );
    expect(await client.next(5_000)).toMatchObject({
      type: 'operator_session.revoked',
      data: { sessionId: operator.sessionId, reason: 'revoked_by_operator' },
    });
    await closedWithin5s(client, started);
    other.send({ type: 'heartbeat' });
    expect((await other.next()).type).toBe('connection.heartbeat');
    // The token of the revoked session opens nothing.
    const again = await SocketClient.open(api.port);
    again.send({ type: 'authenticate', accessToken: operator.token });
    expect(await again.closed).toBe(4401);
  });

  it('closes the sockets of a disabled operator within 5 seconds', async () => {
    const operator = await signIn(['branches.view']);
    const client = await connect(operator.token);
    const started = Date.now();
    await q(`UPDATE operators SET status = 'disabled', version = version + 1 WHERE id = $1`, [
      operator.operatorId,
    ]);
    await closedWithin5s(client, started);
  });
});

describe('the LISTEN connection and the upgrade', () => {
  it('closes every socket with 1013 when it is lost, and comes back', async () => {
    const operator = await signIn(['branches.view']);
    const client = await connect(operator.token);
    await q(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE application_name = 'club-server-listen' AND datname = $1`,
      [sandbox.database],
    );
    expect(await client.closed).toBe(1013);
    await expect
      .poll(
        async () => {
          const next = await SocketClient.open(api.port);
          return (await next.authenticate(operator.token)).type;
        },
        { timeout: 10_000, interval: 500 },
      )
      .toBe('connection.authenticated');
  });

  it('is at one exact path, and refuses another origin', async () => {
    const refused = (path: string, origin: string) =>
      SocketClient.refusal(api.port, path, { origin });
    expect(await refused(MANAGER_SOCKET_PATH, 'https://evil.example.com')).toBe(403);
    expect(await refused(`${MANAGER_SOCKET_PATH}?t=1`, ORIGIN)).toBe(404);
    expect(await refused('/api/v1/branches', ORIGIN)).toBe(404);
  });
});
