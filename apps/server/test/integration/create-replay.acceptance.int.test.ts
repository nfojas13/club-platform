import { randomUUID } from 'node:crypto';
import type { PermissionKey } from '@club/contracts';
import { PERMISSION_KEYS } from '@club/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

/**
 * P1-37: "Repeating a create request with the same idempotency key returns the original response
 * in the operators and permission sets APIs, not the current record" (spec rule 11), and who may
 * be given that stored response (rule 10: every permission is enforced in the API).
 */

let h: ApiHarness;
let owner: SignedIn;
let counter = 0;
const unique = (prefix: string) => `${prefix}.${++counter}`;
const secret = () => `Canary-${randomUUID()}`;

beforeAll(async () => {
  h = await ApiHarness.start();
  await h.query("INSERT INTO organization (id, name) VALUES (uuidv7(), 'Pixel Arena')");
  const who = await h.createOperator();
  await h.query(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id)
     SELECT uuidv7(), $1, id FROM permission_sets WHERE system_key = 'owner'`,
    [who.id],
  );
  owner = await h.signIn(who);
});
afterAll(async () => {
  await h?.close();
});

const call = (
  method: string,
  path: string,
  who: SignedIn | undefined,
  body?: unknown,
  key?: string,
) =>
  h.request(method, path, {
    ...(who === undefined ? {} : { token: who.token }),
    ...(body === undefined ? {} : { body }),
    ...(key === undefined ? {} : { headers: { 'idempotency-key': key } }),
  });

const operatorBody = (password = secret()) => ({
  username: unique('new'),
  displayName: 'As first created',
  temporaryPassword: password,
});
const setBody = (permissions: readonly PermissionKey[] = ['hosts.view']) => ({
  name: unique('Shift lead'),
  permissions: [...permissions],
});

function expectStatus(reply: ApiReply, status: number): Record<string, unknown> {
  expect(reply.status, reply.text).toBe(status);
  return reply.json as Record<string, unknown>;
}

/** An operator who may create both operators and permission sets. */
const manager = () =>
  h.signedInOperator({
    assignments: [
      {
        permissions: ['operators.view', 'operators.manage', 'permission_sets.manage', 'hosts.view'],
      },
    ],
  });

describe('P1-37: POST /operators replayed with the same key', () => {
  it('rule-11 answers the first response after rename, password reset and disable', async () => {
    const body = operatorBody();
    const key = randomUUID();
    const first = expectStatus(await call('POST', '/operators', owner, body, key), 201);
    const id = first.id as string;

    const renamed = expectStatus(
      await call('PATCH', `/operators/${id}`, owner, {
        version: first.version,
        displayName: 'Renamed since',
      }),
      200,
    );
    const reset = expectStatus(
      await call('POST', `/operators/${id}/reset-password`, owner, {
        version: renamed.version,
        temporaryPassword: secret(),
      }),
      200,
    );
    expectStatus(
      await call('POST', `/operators/${id}/disable`, owner, {
        version: reset.version,
        reason: 'left',
      }),
      200,
    );

    const replay = await call('POST', '/operators', owner, body, key);
    expect(expectStatus(replay, 201)).toEqual(first);
    expect(replay.headers.get('cache-control')).toBe('no-store');
    // The record itself is not touched by the replay.
    const now = expectStatus(await call('GET', `/operators/${id}`, owner), 200);
    expect(now).toMatchObject({ displayName: 'Renamed since', status: 'disabled' });
    expect(
      await h.query('SELECT 1 FROM operators WHERE username = $1', [body.username]),
    ).toHaveLength(1);
  });

  it('rule-11 ten simultaneous submits create one operator and all get the same response', async () => {
    const body = operatorBody();
    const key = randomUUID();
    const replies = await Promise.all(
      Array.from({ length: 10 }, () => call('POST', '/operators', owner, body, key)),
    );
    const bodies = replies.map((r) => expectStatus(r, 201));
    for (const b of bodies) expect(b).toEqual(bodies[0]);
    expect(
      await h.query(
        `SELECT 1 FROM audit_log WHERE action = 'operator.created' AND entity_id = $1`,
        [bodies[0]?.id],
      ),
    ).toHaveLength(1);
  });

  it('rule-11 a different temporary password under the same key is another request (422)', async () => {
    const body = operatorBody();
    const key = randomUUID();
    expectStatus(await call('POST', '/operators', owner, body, key), 201);
    const reply = await call(
      'POST',
      '/operators',
      owner,
      { ...body, temporaryPassword: secret() },
      key,
    );
    expect(expectStatus(reply, 422).code).toBe('idempotency_key_reused');
  });

  it('never stores, replays, audits or logs the temporary password of a create or a reset', async () => {
    const [created, reset] = [secret(), secret()];
    const body = operatorBody(created);
    const key = randomUUID();
    const first = await call('POST', '/operators', owner, body, key);
    const view = expectStatus(first, 201);
    const replay = await call('POST', '/operators', owner, body, key);
    const resetKey = randomUUID();
    const resetBody = { version: view.version, temporaryPassword: reset };
    const resetPath = `/operators/${view.id as string}/reset-password`;
    const r1 = await call('POST', resetPath, owner, resetBody, resetKey);
    const r2 = await call('POST', resetPath, owner, resetBody, resetKey);
    expectStatus(r1, 200);
    expectStatus(r2, 200);

    const stored = await h.query(
      'SELECT t::text AS row FROM idempotency_keys t WHERE key = ANY($1)',
      [[key, resetKey]],
    );
    expect(stored).toHaveLength(2);
    const audit = await h.query('SELECT t::text AS row FROM audit_log t');
    const everything = [
      JSON.stringify(stored),
      JSON.stringify(audit),
      first.text,
      replay.text,
      r1.text,
      r2.text,
      h.capture.text,
    ].join('\n');
    for (const password of [created, reset]) expect(everything).not.toContain(password);
    expect(JSON.stringify(stored)).not.toMatch(/argon2|passwordHash|temporaryPassword/i);
  });
});

describe('P1-37: POST /permission-sets replayed with the same key', () => {
  it('rule-11 answers the first response after the set was renamed, emptied and deleted', async () => {
    const body = setBody(['hosts.view', 'operators.view']);
    const key = randomUUID();
    const first = expectStatus(await call('POST', '/permission-sets', owner, body, key), 201);
    const id = first.id as string;

    const changed = expectStatus(
      await call('PATCH', `/permission-sets/${id}`, owner, {
        version: first.version,
        name: unique('Renamed'),
        permissions: [],
      }),
      200,
    );
    expect(expectStatus(await call('POST', '/permission-sets', owner, body, key), 201)).toEqual(
      first,
    );

    expectStatus(
      await call('DELETE', `/permission-sets/${id}?version=${changed.version as number}`, owner),
      204,
    );
    expect(expectStatus(await call('POST', '/permission-sets', owner, body, key), 201)).toEqual(
      first,
    );
    // Nothing was created again.
    expect(await h.query('SELECT 1 FROM permission_sets WHERE name = $1', [body.name])).toEqual([]);
  });

  it('rule-11 a set with every grantable key and a token-like name is stored and replayed', async () => {
    const body = {
      name: randomUUID().replaceAll('-', ''),
      permissions: [...PERMISSION_KEYS],
    };
    const key = randomUUID();
    const first = expectStatus(await call('POST', '/permission-sets', owner, body, key), 201);
    expect(expectStatus(await call('POST', '/permission-sets', owner, body, key), 201)).toEqual(
      first,
    );
  });

  it('rule-11 ten simultaneous submits create one set and all get the same response', async () => {
    const body = setBody();
    const key = randomUUID();
    const replies = await Promise.all(
      Array.from({ length: 10 }, () => call('POST', '/permission-sets', owner, body, key)),
    );
    const bodies = replies.map((r) => expectStatus(r, 201));
    for (const b of bodies) expect(b).toEqual(bodies[0]);
    expect(
      await h.query('SELECT 1 FROM permission_sets WHERE name = $1', [body.name]),
    ).toHaveLength(1);
  });
});

describe.each([
  {
    path: '/operators',
    make: () => operatorBody() as Record<string, unknown>,
    taken: 'username_taken',
  },
  {
    path: '/permission-sets',
    make: () => setBody() as Record<string, unknown>,
    taken: 'permission_set_name_taken',
  },
])('rule-10 who may get the stored response of POST $path', ({ path, make, taken }) => {
  async function created() {
    const creator = await manager();
    const body = make();
    const key = randomUUID();
    const first = expectStatus(await call('POST', path, creator, body, key), 201);
    return { creator, body, key, first };
  }
  const expectNoLeak = (reply: ApiReply, first: Record<string, unknown>) => {
    expect(reply.text).not.toContain(first.id as string);
  };

  it('another permitted operator with the same key and body does not get it', async () => {
    const { body, key, first } = await created();
    const reply = await call('POST', path, await manager(), body, key);
    expect(expectStatus(reply, 409).code).toBe(taken);
    expectNoLeak(reply, first);
  });

  it('another operator without the permission is refused', async () => {
    const { body, key, first } = await created();
    const viewer = await h.signedInOperator({
      assignments: [{ permissions: ['operators.view'] }],
    });
    const reply = await call('POST', path, viewer, body, key);
    expectStatus(reply, 403);
    expectNoLeak(reply, first);
  });

  it('a request without a token is refused', async () => {
    const { body, key, first } = await created();
    const reply = await call('POST', path, undefined, body, key);
    expectStatus(reply, 401);
    expectNoLeak(reply, first);
  });

  it('the creator who has since lost the permission is refused', async () => {
    const { creator, body, key, first } = await created();
    await h.query('DELETE FROM operator_assignments WHERE operator_id = $1', [creator.id]);
    const reply = await call('POST', path, creator, body, key);
    expectStatus(reply, 403);
    expectNoLeak(reply, first);
  });

  it('the creator who now holds the permission for one branch only is refused', async () => {
    const { creator, body, key, first } = await created();
    await h.query('UPDATE operator_assignments SET branch_id = $2 WHERE operator_id = $1', [
      creator.id,
      await h.createBranch(),
    ]);
    const reply = await call('POST', path, creator, body, key);
    expectStatus(reply, 403);
    expectNoLeak(reply, first);
  });

  it('the creator who was disabled since is refused', async () => {
    const { creator, body, key, first } = await created();
    const now = expectStatus(await call('GET', `/operators/${creator.id}`, owner), 200);
    expectStatus(
      await call('POST', `/operators/${creator.id}/disable`, owner, {
        version: now.version,
        reason: 'left',
      }),
      200,
    );
    const reply = await call('POST', path, creator, body, key);
    expectStatus(reply, 401);
    expectNoLeak(reply, first);
  });
});
