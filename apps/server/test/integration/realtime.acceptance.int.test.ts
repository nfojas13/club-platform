import { randomBytes, randomUUID } from 'node:crypto';
import { MANAGER_SOCKET_PATH, SOCKET_LIMITS } from '@club/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Secret } from '../../src/common/secret.js';
import { AccessTokenService } from '../../src/modules/auth/index.js';
import {
  Client,
  ORIGIN,
  PASSWORD,
  Stack,
  dbProxy,
  refusal,
  sleep,
  violations,
  type Api,
  type Message,
} from './realtime-acceptance-harness.js';

/**
 * P1-21 acceptance tests: the manager socket, from the criteria in
 * docs/architecture/07-phase-1-tasks.md, ADR 0019 and the contract.
 */

let stack: Stack;
let api: Api;
const timings: string[] = [];

beforeAll(async () => {
  stack = await Stack.start();
  api = await stack.startApi();
});
afterEach(async () => {
  await Client.closeAll();
});
afterAll(async () => {
  process.stdout.write(`\nP1-21 measured times\n${timings.join('\n')}\n`);
  await stack?.stop();
});

/** Waits for the close and checks the code and the 5 second limit. */
async function closedWithin5s(client: Client, started: number, code: number, label: string) {
  const closed = await client.closeCodeWithin(7_000);
  const took = Date.now() - started;
  timings.push(`  ${label}: ${took} ms (close ${closed})`);
  expect(closed, label).toBe(code);
  expect(took, label).toBeLessThan(5_000);
}

/** A socket whose first message is `message` must end with `code`, without being authenticated. */
async function refusedFirst(message: string | Buffer, code: number | number[]) {
  const client = await Client.open(api.port);
  client.socket.send(message);
  const closed = await client.closeCodeWithin(4_000);
  expect([code].flat()).toContain(closed);
  expect(client.messages.filter((m) => m.type !== 'connection.error')).toEqual([]);
  return client;
}
const auth = (accessToken: string) => JSON.stringify({ type: 'authenticate', accessToken });

// ================================================================ authentication

describe('token in the first message', () => {
  it('closes a socket that sends no token after the 5 second timeout with 4408', async () => {
    const started = Date.now();
    const client = await Client.open(api.port);
    const closed = await client.closeCodeWithin(9_000);
    const took = Date.now() - started;
    timings.push(`  auth timeout: ${took} ms`);
    expect(closed).toBe(4408);
    expect(took).toBeGreaterThan(SOCKET_LIMITS.authTimeoutMs - 500);
    expect(took).toBeLessThan(SOCKET_LIMITS.authTimeoutMs + 1_500);
    expect(client.messages.map((m) => m.data.code)).toEqual(['timeout']);
  });

  it('does not take a token from the URL or from the Authorization header', async () => {
    const { token } = await stack.signIn(api);
    for (const query of [`?access_token=${token}`, `?token=${token}`]) {
      expect(await refusal(api.port, `${MANAGER_SOCKET_PATH}${query}`, { origin: ORIGIN })).toBe(
        404,
      );
    }
    const client = await Client.open(api.port, {
      origin: ORIGIN,
      authorization: `Bearer ${token}`,
    });
    client.send({ type: 'heartbeat' });
    expect([4400, 4401]).toContain(await client.closeCodeWithin(3_000));
  });

  it.each([
    ['heartbeat', { type: 'heartbeat' }],
    ['subscribe', { type: 'subscribe', requestId: randomUUID(), topics: [] }],
  ])('closes a socket that sends %s before authenticate', async (_name, message) => {
    await refusedFirst(JSON.stringify(message), [4400, 4401]);
  });

  it('closes garbage, forged, foreign and altered tokens with 4401 and unauthenticated', async () => {
    const who = await stack.signIn(api);
    const claims = { sub: who.operatorId, sid: who.sessionId, av: who.authVersion };
    const foreign = new AccessTokenService(
      new Secret(randomBytes(32).toString('base64')),
      'k1',
      900,
    ).sign(claims, new Date()).token;
    const [header, payload, signature] = who.token.split('.') as [string, string, string];
    const altered = `${header}.${Buffer.from(
      JSON.stringify({
        ...(JSON.parse(Buffer.from(payload, 'base64url').toString()) as object),
        sub: randomUUID(),
      }),
    ).toString('base64url')}.${signature}`;
    const none = `${Buffer.from('{"alg":"none","typ":"at+jwt","kid":"k1"}').toString(
      'base64url',
    )}.${payload}.`;
    for (const bad of ['rubbish', 'a.b.c', foreign, altered, none, `${who.token}x`]) {
      const client = await refusedFirst(auth(bad), 4401);
      expect(client.messages.map((m) => m.data.code)).toEqual(['unauthenticated']);
    }
  });

  it('closes an expired token with 4401', async () => {
    const who = await stack.signIn(api);
    const expired = stack.sign(
      api,
      { sub: who.operatorId, sid: who.sessionId, av: who.authVersion },
      -5,
    );
    await refusedFirst(auth(expired), 4401);
  });

  it('closes a token limited to a password change with 4403', async () => {
    const who = await stack.signIn(api);
    const limited = stack.sign(api, {
      sub: who.operatorId,
      sid: who.sessionId,
      av: who.authVersion,
      scp: 'password_change',
    });
    const client = await refusedFirst(auth(limited), 4403);
    expect(client.messages.map((m) => m.data.code)).toEqual(['password_change_required']);
  });

  it('closes an operator who must change the password with 4403, also with a full token', async () => {
    const operator = await stack.operator(undefined, null, true);
    const session = await stack.session(api, operator.operatorId);
    await refusedFirst(auth(session.token), 4403);
  });

  it.each([
    [
      'a revoked session',
      `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'signed_out' WHERE id = $1`,
      'sessionId',
    ],
    [
      'a disabled operator',
      `UPDATE operators SET status = 'disabled', version = version + 1 WHERE id = $1`,
      'operatorId',
    ],
  ] as const)('closes the token of %s with 4401', async (_name, sql, id) => {
    const who = await stack.signIn(api);
    await stack.q(sql, [who[id]]);
    await refusedFirst(auth(who.token), 4401);
  });

  it('closes the token of an expired session with 4401', async () => {
    const operator = await stack.operator();
    const session = await stack.session(api, operator.operatorId, 'manager_web', -1);
    await refusedFirst(auth(session.token), 4401);
  });

  it('closes a token of an older auth_version with 4401', async () => {
    const who = await stack.signIn(api);
    const old = stack.sign(api, {
      sub: who.operatorId,
      sid: who.sessionId,
      av: who.authVersion - 1,
    });
    await refusedFirst(auth(old), 4401);
  });

  it("closes a token whose session is another operator's with 4401", async () => {
    const [one, two] = [await stack.signIn(api), await stack.signIn(api)];
    const mixed = stack.sign(api, { sub: one.operatorId, sid: two.sessionId, av: one.authVersion });
    await refusedFirst(auth(mixed), 4401);
  });

  it('answers authenticate with the session, the remaining life and the heartbeat interval', async () => {
    const who = await stack.signIn(api);
    const client = await Client.open(api.port);
    const reply = await client.authenticate(who.token);
    expect(reply.type).toBe('connection.authenticated');
    expect(reply.data.sessionId).toBe(who.sessionId);
    expect(reply.data.heartbeatIntervalSeconds).toBe(SOCKET_LIMITS.heartbeatIntervalSeconds);
    expect(reply.data.expiresInSeconds).toBeGreaterThan(890);
    expect(reply.data.expiresInSeconds).toBeLessThanOrEqual(900);
  });

  it('accepts authenticate and subscribe sent without waiting, in order', async () => {
    const branchId = await stack.branch();
    const who = await stack.signIn(api);
    const client = await Client.open(api.port);
    client.send({ type: 'authenticate', accessToken: who.token });
    client.send({ type: 'subscribe', requestId: randomUUID(), topics: [`branch:${branchId}`] });
    expect((await client.next()).type).toBe('connection.authenticated');
    expect((await client.next()).data.topics).toEqual([`branch:${branchId}`]);
  });
});

describe('re-authentication and token expiry', () => {
  const life = (who: { operatorId: string; sessionId: string; authVersion: number }, s: number) =>
    stack.sign(api, { sub: who.operatorId, sid: who.sessionId, av: who.authVersion }, s);

  it('closes the socket with 4401 within 5 seconds of the token expiring', async () => {
    const who = await stack.signIn(api);
    const token = life(who, 3);
    const { exp } = JSON.parse(
      Buffer.from(token.split('.')[1] as string, 'base64url').toString(),
    ) as { exp: number };
    const expiry = exp * 1000;
    const client = await stack.connect(api, token);
    const { code, at } = await client.closed;
    timings.push(`  token expiry -> close: ${at - expiry} ms after exp (close ${code})`);
    expect(code).toBe(4401);
    expect(at - expiry).toBeLessThan(5_000);
    expect(at).toBeGreaterThan(expiry - 1_200);
  });

  it('stays open past the first expiry after authenticate with a new token', async () => {
    const branchId = await stack.branch();
    const who = await stack.signIn(api);
    const client = await stack.subscribed(api, life(who, 3), branchId);
    const reply = await client.authenticate(life(who, 600));
    expect(reply.type).toBe('connection.authenticated');
    expect(reply.data.expiresInSeconds).toBeGreaterThan(500);
    await sleep(5_000);
    expect(client.closeCode).toBeUndefined();
    client.send({ type: 'heartbeat' });
    const beat = await client.next();
    expect(beat.data.expiresInSeconds).toBeGreaterThan(500);
    // The subscription is still there.
    await stack.rest(api, who.token, 'PATCH', `/branches/${branchId}`, { version: 1, name: 'Re' });
    expect((await client.next(10_000)).type).toBe('branch.updated');
  });

  it('closes with 4401 on another session of the same operator', async () => {
    const who = await stack.signIn(api);
    const second = await stack.session(api, who.operatorId);
    const client = await stack.connect(api, who.token);
    client.send({ type: 'authenticate', accessToken: second.token });
    expect(await client.closeCodeWithin(3_000)).toBe(4401);
  });

  it('closes with 4401 on a token of another operator, and never serves that operator', async () => {
    const limited = await stack.signIn(api, ['mobile.use']);
    const owner = await stack.signIn(api);
    const branchId = await stack.branch();
    const client = await stack.connect(api, limited.token);
    client.send({ type: 'authenticate', accessToken: owner.token });
    client.send({ type: 'subscribe', requestId: randomUUID(), topics: [`branch:${branchId}`] });
    expect(await client.closeCodeWithin(3_000)).toBe(4401);
    expect(client.messages.filter((m) => m.type === 'subscription.updated')).toEqual([]);
  });

  it.each([
    ['a bad token', 4401],
    ['an expired token', 4401],
    ['a password-change token', 4403],
  ] as const)('closes an open socket that sends %s', async (name, code) => {
    const who = await stack.signIn(api);
    const claims = { sub: who.operatorId, sid: who.sessionId, av: who.authVersion };
    const next =
      name === 'a bad token'
        ? 'nonsense'
        : name === 'an expired token'
          ? stack.sign(api, claims, -5)
          : stack.sign(api, { ...claims, scp: 'password_change' });
    const client = await stack.connect(api, who.token);
    client.send({ type: 'authenticate', accessToken: next });
    expect(await client.closeCodeWithin(3_000)).toBe(code);
  });
});

// ================================================================ subscriptions

describe('subscriptions check permission and branch', () => {
  const ask = async (client: Client, ...topics: string[]) =>
    (await client.subscribe(topics)).data as {
      topics: string[];
      refused: { topic: string; code: string }[];
    };

  it('gives the same answer for a forbidden branch, an unknown branch and a malformed topic', async () => {
    const [mine, other] = [await stack.branch(), await stack.branch()];
    const limited = await stack.signIn(api, ['branches.view'], mine);
    const client = await stack.connect(api, limited.token);
    const bad = [
      `branch:${other}`,
      `branch:${randomUUID()}`,
      'branch:not-a-uuid',
      'branch:',
      `branch:${mine}:map`,
      `branch:${mine}:payments`,
      ` branch:${mine}`,
      `Branch:${mine}`,
      `tournament:${randomUUID()}`,
      'branch:*',
      "branch:' OR 1=1 --",
    ];
    const answer = await ask(client, `branch:${mine}`, ...bad);
    expect(answer.topics).toEqual([`branch:${mine}`]);
    expect(answer.refused).toEqual(bad.map((topic) => ({ topic, code: 'topic_unavailable' })));
    expect(client.closeCode).toBeUndefined();
  });

  it('refuses every branch to an operator without branches.view', async () => {
    const branchId = await stack.branch();
    const none = await stack.signIn(api, ['mobile.use', 'operators.view']);
    const client = await stack.connect(api, none.token);
    expect((await ask(client, `branch:${branchId}`)).topics).toEqual([]);
  });

  it('echoes the requestId and replaces the whole set; an empty list ends all', async () => {
    const [a, b] = [await stack.branch(), await stack.branch()];
    const owner = await stack.signIn(api);
    const client = await stack.subscribed(api, owner.token, a);
    const requestId = randomUUID();
    const reply = await client.subscribe([`branch:${b}`], requestId);
    expect(reply.data).toEqual({ requestId, topics: [`branch:${b}`], refused: [] });
    // Events of the branch that was dropped no longer arrive.
    await stack.rest(api, owner.token, 'PATCH', `/branches/${a}`, { version: 1, name: 'Gone' });
    await stack.rest(api, owner.token, 'PATCH', `/branches/${b}`, { version: 1, name: 'Kept' });
    const event = await client.next(10_000);
    expect(event.branchId).toBe(b);
    expect(await client.ping()).toEqual([]);
    expect((await client.subscribe([])).data.topics).toEqual([]);
    await stack.rest(api, owner.token, 'PATCH', `/branches/${b}`, { version: 2, name: 'Silent' });
    await sleep(2_500);
    expect(await client.ping()).toEqual([]);
  });

  it('takes 50 topics and closes on 51', async () => {
    const owner = await stack.signIn(api);
    const client = await stack.connect(api, owner.token);
    const topics = Array.from({ length: 51 }, () => `branch:${randomUUID()}`);
    expect((await ask(client, ...topics.slice(0, 50))).refused).toHaveLength(50);
    client.send({ type: 'subscribe', requestId: randomUUID(), topics });
    expect(await client.closeCodeWithin(3_000)).toBe(4400);
  });
});

describe('permission removal ends the subscription within 5 seconds', () => {
  it('when the assignment is replaced over the API (closes or unsubscribes)', async () => {
    const [mine, other] = [await stack.branch(), await stack.branch()];
    const admin = await stack.signIn(api);
    const operator = await stack.signIn(api, ['branches.view'], mine);
    const client = await stack.subscribed(api, operator.token, mine);
    const started = Date.now();
    const response = await stack.rest(
      api,
      admin.token,
      'PUT',
      `/operators/${operator.operatorId}/assignments`,
      {
        version: await stack.versionOf('operators', operator.operatorId),
        assignments: [{ permissionSetId: operator.setId, branchId: other }],
      },
    );
    expect(response.status).toBe(200);
    const first = await client.next(7_000);
    const took = Date.now() - started;
    timings.push(`  assignment moved to another branch: ${took} ms (${first.type})`);
    expect(took).toBeLessThan(5_000);
    if (first.type === 'subscription.updated') {
      expect(first.data.topics).toEqual([]);
      await stack.rest(api, admin.token, 'PATCH', `/branches/${mine}`, { version: 1, name: 'No' });
      await sleep(2_500);
      expect(await client.ping()).toEqual([]);
    } else {
      expect(await client.closeCodeWithin(2_000)).toBe(4401);
      // With a new token, the old branch is refused.
      const session = await stack.session(api, operator.operatorId);
      const again = await stack.connect(api, session.token);
      expect((await again.subscribe([`branch:${mine}`])).data.topics).toEqual([]);
    }
  });

  it('when the key is taken out of the permission set, keeping the other topics', async () => {
    const [a, b] = [await stack.branch(), await stack.branch()];
    const operator = await stack.signIn(api, ['mobile.use'], a);
    const viewer = await stack.insert(
      `INSERT INTO permission_sets (id, name) VALUES (uuidv7(), $1)`,
      [`viewer ${randomUUID()}`],
    );
    await stack.q(`INSERT INTO permission_set_items VALUES ($1, 'branches.view')`, [viewer]);
    const second = await stack.insert(
      `INSERT INTO permission_sets (id, name) VALUES (uuidv7(), $1)`,
      [`viewer ${randomUUID()}`],
    );
    await stack.q(`INSERT INTO permission_set_items VALUES ($1, 'branches.view')`, [second]);
    for (const [set, branch] of [
      [viewer, a],
      [second, b],
    ]) {
      await stack.q(
        'INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id) VALUES (uuidv7(), $1, $2, $3)',
        [operator.operatorId, set, branch],
      );
    }
    const client = await stack.subscribed(api, operator.token, a, b);
    const started = Date.now();
    await stack.q('DELETE FROM permission_set_items WHERE permission_set_id = $1', [viewer]);
    const message = await client.next(7_000);
    timings.push(`  key removed from set: ${Date.now() - started} ms`);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(message.data).toEqual({
      topics: [`branch:${b}`],
      refused: [{ topic: `branch:${a}`, code: 'topic_unavailable' }],
    });
    expect(client.closeCode).toBeUndefined();
  });
});

// ================================================================ revocation

describe('revoking a session closes its socket within 5 seconds', () => {
  async function revoked(client: Client, sessionId: string, started: number, reason: string) {
    const message = await client.next(7_000);
    expect(message).toMatchObject({
      type: 'operator_session.revoked',
      data: { sessionId, reason },
    });
    await closedWithin5s(client, started, 4401, `revoked: ${reason}`);
  }

  /** A real mobile sign-in over the API. */
  async function login(username: string) {
    const response = await fetch(`http://127.0.0.1:${api.port}/api/v1/auth/mobile/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { accessToken: string; refreshToken: string };
    stack.signedTokens.push(body.accessToken);
    const sid = (
      JSON.parse(Buffer.from(body.accessToken.split('.')[1] as string, 'base64url').toString()) as {
        sid: string;
      }
    ).sid;
    return { ...body, sessionId: sid };
  }

  it('sign-out: every socket of that session, and only those', async () => {
    const operator = await stack.operator();
    const gone = await login(operator.username);
    const stays = await login(operator.username);
    const first = await stack.connect(api, gone.accessToken);
    const second = await stack.connect(api, gone.accessToken);
    const other = await stack.connect(api, stays.accessToken);
    const started = Date.now();
    const response = await stack.rest(api, gone.accessToken, 'POST', '/auth/logout');
    expect(response.status).toBe(204);
    await revoked(first, gone.sessionId, started, 'signed_out');
    await revoked(second, gone.sessionId, started, 'signed_out');
    expect(await other.ping()).toEqual([]);
  });

  it('revoke of one of the own sessions from another', async () => {
    const operator = await stack.operator();
    const lost = await login(operator.username);
    const mine = await login(operator.username);
    const client = await stack.connect(api, lost.accessToken);
    const other = await stack.connect(api, mine.accessToken);
    const started = Date.now();
    const response = await stack.rest(
      api,
      mine.accessToken,
      'DELETE',
      `/auth/sessions/${lost.sessionId}`,
    );
    expect(response.status).toBe(204);
    await revoked(client, lost.sessionId, started, 'revoked_by_operator');
    expect(await other.ping()).toEqual([]);
  });

  it('remote revoke of all sessions by an administrator', async () => {
    const admin = await stack.signIn(api);
    const who = await stack.signIn(api, ['branches.view']);
    const client = await stack.connect(api, who.token);
    const bystander = await stack.connect(api, admin.token);
    const started = Date.now();
    const response = await stack.rest(
      api,
      admin.token,
      'DELETE',
      `/operators/${who.operatorId}/sessions`,
    );
    expect(response.status).toBe(204);
    await revoked(client, who.sessionId, started, 'revoked_by_operator');
    expect(await bystander.ping()).toEqual([]);
  });

  async function closedAfter(label: string, path: string, body: Record<string, unknown>) {
    const admin = await stack.signIn(api);
    const who = await stack.signIn(api, ['branches.view']);
    const client = await stack.connect(api, who.token);
    const started = Date.now();
    const response = await stack.rest(
      api,
      admin.token,
      'POST',
      `/operators/${who.operatorId}/${path}`,
      { version: await stack.versionOf('operators', who.operatorId), ...body },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    await closedWithin5s(client, started, 4401, label);
  }

  it('disable of the operator', async () => {
    await closedAfter('disable', 'disable', { reason: 'left the club' });
  });

  it('password reset of the operator', async () => {
    await closedAfter('password reset', 'reset-password', {
      temporaryPassword: 'Temp-Accept-99182-xy',
    });
  });

  it('password change from another device', async () => {
    const operator = await stack.operator(['mobile.use', 'branches.view']);
    const other = await login(operator.username);
    const changing = await login(operator.username);
    const client = await stack.connect(api, other.accessToken);
    const started = Date.now();
    const response = await stack.rest(api, changing.accessToken, 'POST', '/auth/change-password', {
      currentPassword: PASSWORD,
      newPassword: 'Another-Long-Passw0rd-5512',
    });
    expect(response.status, await response.clone().text()).toBe(204);
    await closedWithin5s(client, started, 4401, 'password change');
  });

  it('removal of mobile.use ends the mobile session, not the web one', async () => {
    const admin = await stack.signIn(api);
    const who = await stack.signIn(api, ['mobile.use', 'branches.view'], null, 'manager_mobile');
    const web = await stack.session(api, who.operatorId, 'manager_web');
    const onlyView = await stack.insert(
      `INSERT INTO permission_sets (id, name) VALUES (uuidv7(), $1)`,
      [`view ${randomUUID()}`],
    );
    await stack.q(`INSERT INTO permission_set_items VALUES ($1, 'branches.view')`, [onlyView]);
    const mobile = await stack.connect(api, who.token);
    const desktop = await stack.connect(api, web.token);
    const started = Date.now();
    const response = await stack.rest(
      api,
      admin.token,
      'PUT',
      `/operators/${who.operatorId}/assignments`,
      {
        version: await stack.versionOf('operators', who.operatorId),
        assignments: [{ permissionSetId: onlyView }],
      },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    await revoked(mobile, who.sessionId, started, 'permission_revoked');
    // The assignment change may or may not end the web session; if it stays, it must answer.
    const row = (
      await stack.q(
        'SELECT s.revoked_at, o.auth_version FROM operator_sessions s JOIN operators o ON o.id = s.operator_id WHERE s.id = $1',
        [web.sessionId],
      )
    )[0] as { revoked_at: Date | null; auth_version: number };
    if (row.revoked_at === null && row.auth_version === web.authVersion) {
      expect(await desktop.ping()).toEqual([]);
    }
  });

  it('expiry of the session, which writes nothing', async () => {
    const operator = await stack.operator(['branches.view']);
    const expiry = Date.now() + 3_000;
    const who = await stack.session(api, operator.operatorId, 'manager_web', 3);
    const client = await stack.connect(api, who.token);
    const { code, at } = await client.closed;
    timings.push(`  session expiry -> close: ${at - expiry} ms after expiry (close ${code})`);
    expect(code).toBe(4401);
    expect(at - expiry).toBeLessThan(5_000);
  });
});

// ================================================================ events

describe('an outbox event reaches subscribers', () => {
  it('branch.updated after a rename and an archive reaches only entitled subscribers', async () => {
    const [branchId, otherId] = [await stack.branch(), await stack.branch()];
    const owner = await stack.signIn(api);
    const local = await stack.signIn(api, ['branches.view'], branchId);
    const foreign = await stack.signIn(api, ['branches.view'], otherId);
    const without = await stack.signIn(api, ['mobile.use']);

    const entitled = [
      await stack.subscribed(api, owner.token, branchId),
      await stack.subscribed(api, local.token, branchId),
    ];
    const notSubscribed = await stack.connect(api, owner.token);
    const elsewhere = await stack.subscribed(api, owner.token, otherId);
    const otherBranch = await stack.subscribed(api, foreign.token, otherId);
    await otherBranch.subscribe([`branch:${branchId}`, `branch:${otherId}`]);
    const noPermission = await stack.connect(api, without.token);
    await noPermission.subscribe([`branch:${branchId}`]);
    const unauthenticated = await Client.open(api.port);

    const started = Date.now();
    const rename = await stack.rest(api, owner.token, 'PATCH', `/branches/${branchId}`, {
      version: 1,
      name: 'Secret new name',
    });
    expect(rename.status).toBe(200);
    const first: Message[] = [];
    for (const client of entitled) first.push(await client.next(10_000));
    timings.push(`  rename -> branch.updated: ${Date.now() - started} ms`);
    for (const event of first) {
      expect(event).toMatchObject({
        type: 'branch.updated',
        v: 1,
        branchId,
        data: { branchId, version: 2 },
      });
      // Ids and version only.
      expect(Object.keys(event.data).sort()).toEqual(['branchId', 'version']);
      expect(JSON.stringify(event)).not.toContain('Secret new name');
    }
    expect(first[0]?.id).toBe(first[1]?.id);
    const outbox = await stack.q('SELECT id FROM outbox_events WHERE aggregate_id = $1', [
      branchId,
    ]);
    expect(outbox.map((r) => r.id)).toEqual([first[0]?.id]);

    const archive = await stack.rest(api, owner.token, 'POST', `/branches/${branchId}/archive`, {
      version: 2,
    });
    expect(archive.status).toBe(200);
    const [allBranches, assigned] = entitled as [Client, Client];
    expect((await allBranches.next(10_000)).data).toEqual({ branchId, version: 3 });
    // The operator assigned to the archived branch loses that access: closed with 4401 within 5 s.
    expect(await assigned.closeCodeWithin(5_000)).toBe(4401);
    await sleep(1_500);
    for (const client of [notSubscribed, elsewhere, otherBranch, noPermission]) {
      expect((await client.ping()).filter((m) => m.type === 'branch.updated')).toEqual([]);
    }
    expect(unauthenticated.messages.filter((m) => m.type === 'branch.updated')).toEqual([]);
  });

  it('a refused or failed change publishes nothing', async () => {
    const [mine, other] = [await stack.branch(), await stack.branch()];
    const owner = await stack.signIn(api);
    const outsider = await stack.signIn(api, ['branches.view', 'branches.manage'], other);
    const client = await stack.subscribed(api, owner.token, mine);
    const stale = await stack.rest(api, owner.token, 'PATCH', `/branches/${mine}`, {
      version: 9,
      name: 'x',
    });
    const denied = await stack.rest(api, outsider.token, 'PATCH', `/branches/${mine}`, {
      version: 1,
      name: 'x',
    });
    expect(stale.status).toBe(409);
    // 403 or 404: REST does not say whether a branch of others exists.
    expect([403, 404]).toContain(denied.status);
    await sleep(2_500);
    expect(await client.ping()).toEqual([]);
    expect(await stack.q('SELECT 1 FROM outbox_events WHERE aggregate_id = $1', [mine])).toEqual(
      [],
    );
  });

  it('does not forward notifications that are not a known, valid event, and survives them', async () => {
    const branchId = await stack.branch();
    const owner = await stack.signIn(api);
    const client = await stack.subscribed(api, owner.token, branchId);
    const base = {
      id: randomUUID(),
      type: 'branch.updated',
      v: 1,
      branchId,
      occurredAt: '2026-12-24T06:00:00Z',
      data: { branchId, version: 7 },
    };
    const bad = [
      'not json',
      '',
      'null',
      '{}',
      JSON.stringify({ ...base, type: 'connection.authenticated' }),
      JSON.stringify({
        ...base,
        type: 'operator_session.revoked',
        data: { sessionId: owner.sessionId, reason: 'disabled' },
      }),
      JSON.stringify({ ...base, data: { branchId } }),
      JSON.stringify({ ...base, branchId: undefined }),
    ];
    for (const payload of bad) await stack.q("SELECT pg_notify('club_realtime', $1)", [payload]);
    await stack.q("SELECT pg_notify('club_realtime', $1)", [JSON.stringify(base)]);
    const got = await client.next(5_000);
    expect(got).toMatchObject({ type: 'branch.updated', data: { branchId, version: 7 } });
    expect(await client.ping()).toEqual([]);
  });
});

// ================================================================ message limits

describe('message size and rate are limited', () => {
  const padded = (message: object, bytes: number) => JSON.stringify(message).padEnd(bytes, ' ');

  it('accepts a message of exactly 8192 bytes and closes on 8193 with 1009', async () => {
    const who = await stack.signIn(api);
    const client = await stack.connect(api, who.token);
    client.send(padded({ type: 'heartbeat' }, SOCKET_LIMITS.maxMessageBytes));
    expect((await client.next()).type).toBe('connection.heartbeat');
    client.send(padded({ type: 'heartbeat' }, SOCKET_LIMITS.maxMessageBytes + 1));
    expect(await client.closeCodeWithin(3_000)).toBe(1009);
  });

  it('applies the size limit before authentication and across fragments', async () => {
    const early = await Client.open(api.port);
    early.socket.send('x'.repeat(100_000));
    expect(await early.closeCodeWithin(3_000)).toBe(1009);
    const parts = await Client.open(api.port);
    for (let i = 0; i < 9; i++) parts.socket.send('x'.repeat(1_000), { fin: false });
    expect(await parts.closeCodeWithin(3_000)).toBe(1009);
  });

  it.each([
    ['not JSON', '{'],
    ['an array', '[]'],
    ['null', 'null'],
    ['an unknown type', '{"type":"publish"}'],
    ['an unknown field', '{"type":"heartbeat","x":1}'],
    ['a subscribe without requestId', '{"type":"subscribe","topics":[]}'],
    ['a requestId that is no id', '{"type":"subscribe","requestId":"1","topics":[]}'],
    [
      'a topic that is not text',
      '{"type":"subscribe","requestId":"0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c03","topics":[1]}',
    ],
    ['authenticate without a token', '{"type":"authenticate"}'],
  ])('closes an authenticated socket that sends %s with 4400', async (_name, text) => {
    const who = await stack.signIn(api);
    const client = await stack.connect(api, who.token);
    client.send(text);
    expect(await client.closeCodeWithin(3_000)).toBe(4400);
  });

  it('closes on a binary frame', async () => {
    await refusedFirst(Buffer.from('{"type":"heartbeat"}'), 4400);
    const who = await stack.signIn(api);
    const client = await stack.connect(api, who.token);
    client.socket.send(Buffer.from('{"type":"heartbeat"}'));
    expect(await client.closeCodeWithin(3_000)).toBe(4400);
  });

  it('answers a burst of 20 messages and closes a flood with 4429', async () => {
    const who = await stack.signIn(api);
    const client = await stack.connect(api, who.token); // 1 of 20
    for (let i = 0; i < 19; i++) client.send({ type: 'heartbeat' });
    for (let i = 0; i < 19; i++) expect((await client.next()).type).toBe('connection.heartbeat');
    for (let i = 0; i < 10; i++) client.send({ type: 'heartbeat' });
    expect(await client.closeCodeWithin(3_000)).toBe(4429);
    expect(client.messages.at(-1)?.data.code).toBe('rate_limited');
  });

  it('refills at 2 messages a second', async () => {
    const who = await stack.signIn(api);
    const client = await stack.connect(api, who.token);
    for (let i = 0; i < 19; i++) client.send({ type: 'heartbeat' });
    await sleep(5_200);
    for (let i = 0; i < 10; i++) client.send({ type: 'heartbeat' });
    await sleep(1_000);
    expect(client.closeCode).toBeUndefined();
    for (let i = 0; i < 8; i++) client.send({ type: 'heartbeat' });
    expect(await client.closeCodeWithin(3_000)).toBe(4429);
  });
});

describe('connection limits', () => {
  it('holds at most 10 sockets of one session and frees the places', async () => {
    const who = await stack.signIn(api);
    const ten: Client[] = [];
    for (let i = 0; i < 10; i++) ten.push(await stack.connect(api, who.token));
    const eleventh = await Client.open(api.port);
    eleventh.send({ type: 'authenticate', accessToken: who.token });
    expect(await eleventh.closeCodeWithin(3_000)).toBe(1013);
    ten[0]?.socket.close();
    await sleep(300);
    await stack.connect(api, who.token);
  });

  it('holds at most 200 sockets that have not authenticated, over all addresses', async () => {
    expect(SOCKET_LIMITS.maxUnauthenticatedSockets).toBe(200);
    const open = await stack.startApi({}, 0, {
      upgradeBurstPerAddress: 100_000,
      maxUnauthenticatedSocketsPerAddress: 100_000,
    });
    try {
      const who = await stack.signIn(open);
      const silent: Client[] = [];
      for (let i = 0; i < 200; i++) silent.push(await Client.open(open.port));
      let outcome: number | string;
      try {
        const extra = await Client.open(open.port);
        outcome = await extra.closeCodeWithin(1_500);
      } catch {
        outcome = 'upgrade refused';
      }
      expect([1013, 'upgrade refused']).toContain(outcome);
      expect(silent.filter((c) => c.closeCode !== undefined)).toEqual([]);
      await Client.closeAll();
      await stack.connect(open, who.token);
    } finally {
      await Client.closeAll();
      await open.close();
    }
  });

  it('holds 500 sockets, keeps them while healthy and still revokes within 5 seconds', async () => {
    const who: { sessionId: string; token: string }[] = [];
    for (let i = 0; i < 51; i++) who.push(await stack.signIn(api, ['branches.view']));
    const clients: Client[] = [];
    for (let i = 0; i < 50; i++) {
      const batch = await Promise.all(
        Array.from({ length: 10 }, () => stack.connect(api, (who[i] as { token: string }).token)),
      );
      clients.push(...batch);
    }
    let outcome: number | string;
    try {
      const extra = await Client.open(api.port);
      extra.send({ type: 'authenticate', accessToken: who[50]?.token });
      outcome = await extra.closeCodeWithin(3_000);
    } catch {
      outcome = 'upgrade refused';
    }
    expect([1013, 'upgrade refused']).toContain(outcome);
    await sleep(8_000);
    expect(clients.filter((c) => c.closeCode !== undefined)).toHaveLength(0);
    const started = Date.now();
    await stack.q(
      `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_operator'
       WHERE id = $1`,
      [who[25]?.sessionId],
    );
    await closedWithin5s(clients[250] as Client, started, 4401, 'revocation with 500 sockets');
  });

  it('closes a reader that does not take its data, without hurting the others', async () => {
    const branchId = await stack.branch();
    const owner = await stack.signIn(api);
    const slow = await stack.subscribed(api, owner.token, branchId);
    const healthy = await stack.connect(api, owner.token);
    (slow.socket as unknown as { _socket: { pause(): void; resume(): void } })._socket.pause();
    await stack.q(
      `SELECT pg_notify('club_realtime', json_build_object(
         'id', gen_random_uuid(), 'type', 'branch.updated', 'v', 1, 'branchId', $1::text,
         'occurredAt', '2026-12-24T06:00:00Z',
         'data', json_build_object('branchId', $1::text, 'version', g))::text)
       FROM generate_series(1, 60000) AS g`,
      [branchId],
    );
    await sleep(4_000);
    (slow.socket as unknown as { _socket: { pause(): void; resume(): void } })._socket.resume();
    const closed = await slow.closeCodeWithin(20_000);
    timings.push(`  slow reader: close ${closed} after ${slow.messages.length} messages`);
    expect([1013, 1006]).toContain(closed);
    expect(slow.messages.length).toBeLessThan(60_000);
    expect((await healthy.ping()).length).toBe(0);
  });
});

describe('idle timeout', () => {
  it('closes a socket that sends nothing for 90 seconds and keeps one that sends heartbeats', async () => {
    const who = await stack.signIn(api);
    const beating = await stack.connect(api, who.token);
    const started = Date.now();
    const quiet = await stack.connect(api, who.token);
    const timer = setInterval(() => beating.send({ type: 'heartbeat' }), 25_000);
    try {
      const closed = await quiet.closeCodeWithin(100_000);
      const took = Date.now() - started;
      timings.push(`  idle timeout: ${took} ms (close ${closed})`);
      expect(closed).toBe(4408);
      expect(took).toBeGreaterThan(SOCKET_LIMITS.idleTimeoutMs - 1_000);
      expect(took).toBeLessThan(SOCKET_LIMITS.idleTimeoutMs + 5_000);
      expect(beating.closeCode).toBeUndefined();
    } finally {
      clearInterval(timer);
    }
  }, 130_000);
});

// ================================================================ origin and path

describe('origin and path', () => {
  it('allows the listed origin and a client without Origin', async () => {
    const who = await stack.signIn(api);
    for (const headers of [{ origin: ORIGIN }, {}] as Record<string, string>[]) {
      const client = await Client.open(api.port, headers);
      expect((await client.authenticate(who.token)).type).toBe('connection.authenticated');
    }
  });

  it.each([
    'https://evil.example.com',
    'null',
    'http://manager.example.com',
    'https://manager.example.com:8443',
    'https://manager.example.com.evil.net',
    'https://sub.manager.example.com',
  ])('refuses the origin %s with 403', async (origin) => {
    expect(await refusal(api.port, MANAGER_SOCKET_PATH, { origin })).toBe(403);
  });

  it('refuses every Origin when the allowed list is empty', async () => {
    const closed = await stack.startApi({ AUTH_ALLOWED_ORIGINS: '' });
    try {
      expect(await refusal(closed.port, MANAGER_SOCKET_PATH, { origin: ORIGIN })).toBe(403);
      expect(await refusal(closed.port, MANAGER_SOCKET_PATH)).toBe('opened');
    } finally {
      await closed.close();
    }
  });

  it.each([
    `${MANAGER_SOCKET_PATH}/`,
    `${MANAGER_SOCKET_PATH}?`,
    `${MANAGER_SOCKET_PATH}?x=1`,
    `${MANAGER_SOCKET_PATH}/x`,
    `/api/v1${MANAGER_SOCKET_PATH}`,
    '/ws/v1/Manager',
    '/ws/v1/%6Danager',
    '//ws/v1/manager',
    '/ws',
    '/',
  ])('does not upgrade %s', async (path) => {
    const status = await refusal(api.port, path, { origin: ORIGIN });
    // `ws` cannot send a bare trailing `?`; the server then sees the exact path.
    if (path === `${MANAGER_SOCKET_PATH}?`) expect([404, 'opened']).toContain(status);
    else expect(status).toBe(404);
  });

  it('serves no plain HTTP on the socket path and keeps serving REST', async () => {
    const who = await stack.signIn(api);
    const plain = await fetch(`http://127.0.0.1:${api.port}${MANAGER_SOCKET_PATH}`);
    expect(plain.status).toBe(404);
    expect((await stack.rest(api, who.token, 'GET', '/branches')).status).toBe(200);
  });
});

// ================================================================ failing closed

describe('a lost database or LISTEN connection fails closed', () => {
  it('closes every socket with 1013 when the database stops answering, within 5 seconds', async () => {
    const target = stack.sandbox.target;
    const proxy = await dbProxy(target.port);
    const url = new URL(stack.sandbox.appUrl());
    url.port = String(proxy.port);
    const behind = await stack.startApi({ DATABASE_URL: url.toString() });
    try {
      const who = await stack.signIn(behind);
      const clients = [
        await stack.connect(behind, who.token),
        await stack.connect(behind, who.token),
      ];
      await sleep(2_500);
      proxy.freeze();
      const started = Date.now();
      // Revoked while the server cannot see the database.
      await stack.q(
        `UPDATE operator_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_operator'
         WHERE id = $1`,
        [who.sessionId],
      );
      for (const client of clients) {
        await closedWithin5s(client, started, 1013, 'database frozen');
      }
      // New sockets are refused while the database is unreachable.
      let outcome: number | string;
      try {
        const late = await Client.open(behind.port);
        late.send({ type: 'authenticate', accessToken: who.token });
        outcome = await late.closeCodeWithin(8_000);
        expect(late.messages.map((m) => m.type)).not.toContain('connection.authenticated');
      } catch {
        outcome = 'upgrade refused';
      }
      expect([1013, 'upgrade refused']).toContain(outcome);
      proxy.thaw();
      const fresh = await stack.signIn(behind);
      await expect
        .poll(
          async () => {
            try {
              const client = await Client.open(behind.port);
              return (await client.authenticate(fresh.token)).type;
            } catch {
              return 'closed';
            }
          },
          { timeout: 20_000, interval: 500 },
        )
        .toBe('connection.authenticated');
    } finally {
      proxy.thaw();
      await Client.closeAll();
      await behind.close();
      await proxy.close();
    }
  });

  it('closes with 1013 while LISTEN is lost, refuses new sockets, and delivers again', async () => {
    const proxy = await dbProxy(stack.sandbox.target.port);
    const url = new URL(stack.sandbox.appUrl());
    url.port = String(proxy.port);
    // Only this API must have the listener that is ended below.
    await api.close();
    const behind = await stack.startApi({ DATABASE_URL: url.toString() });
    try {
      const branchId = await stack.branch();
      const who = await stack.signIn(behind);
      const client = await stack.subscribed(behind, who.token, branchId);
      proxy.refuseNew(true);
      await stack.q(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE application_name = 'club-server-listen' AND datname = $1`,
        [stack.sandbox.database],
      );
      expect(await client.closeCodeWithin(5_000)).toBe(1013);
      await sleep(2_000);
      let outcome: number | string;
      try {
        const late = await Client.open(behind.port);
        late.send({ type: 'authenticate', accessToken: who.token });
        outcome = await late.closeCodeWithin(5_000);
      } catch {
        outcome = 'upgrade refused';
      }
      expect([1013, 'upgrade refused']).toContain(outcome);
      proxy.refuseNew(false);
      let again: Client | undefined;
      await expect
        .poll(
          async () => {
            try {
              const next = await Client.open(behind.port);
              const type = (await next.authenticate(who.token)).type;
              again = next;
              return type;
            } catch {
              return 'closed';
            }
          },
          { timeout: 20_000, interval: 500 },
        )
        .toBe('connection.authenticated');
      await again?.subscribe([`branch:${branchId}`]);
      await stack.rest(behind, who.token, 'PATCH', `/branches/${branchId}`, {
        version: 1,
        name: 'Back',
      });
      expect((await again?.next(10_000))?.type).toBe('branch.updated');
    } finally {
      await Client.closeAll();
      await behind.close();
      await proxy.close();
      api = await stack.startApi();
    }
  });
});

describe('the server stopping, its logs and the contract', () => {
  it('closes the sockets with 1001 when the API stops', async () => {
    const other = await stack.startApi();
    const who = await stack.signIn(other);
    const client = await stack.connect(other, who.token);
    const silent = await Client.open(other.port);
    const started = Date.now();
    await other.close();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await client.closeCodeWithin(2_000)).toBe(1001);
    expect([1001, 1006]).toContain(await silent.closeCodeWithin(2_000));
  });

  it('never logs a frame or a token', async () => {
    const who = await stack.signIn(api);
    const client = await stack.connect(api, who.token);
    client.send(`{"type":"authenticate","accessToken":"${who.token}","extra":1}`);
    await client.closeCodeWithin(2_000);
    const bad = await Client.open(api.port);
    bad.send(`{"accessToken":"CANARY-frame-text-5531`);
    await bad.closeCodeWithin(2_000);
    const log = api.capture.text;
    expect(log).not.toContain('CANARY-frame-text-5531');
    for (const token of stack.signedTokens) expect(log.includes(token)).toBe(false);
  });

  it('sent only messages that match the contract', () => {
    expect(violations).toEqual([]);
  });
});
