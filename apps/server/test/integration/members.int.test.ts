/**
 * P2-09: the members API against real PostgreSQL, through HTTP.
 */
import { randomUUID } from 'node:crypto';
import type { PermissionKey } from '@club/contracts';
import { verify } from '@node-rs/argon2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PasswordHasher } from '../../src/modules/auth/index.js';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

const TEMPORARY = 'fake-temporary-pass-aaaa';
const SECOND = 'fake-temporary-pass-bbbb';
const BOTH: readonly PermissionKey[] = ['customers.view', 'customers.manage'];

let h: ApiHarness;
let home: string;
let other: string;
/** Manages members in `home` only. */
let staff: SignedIn;
/** Manages members in `other` only. */
let elsewhere: SignedIn;
let counter = 0;

beforeAll(async () => {
  h = await ApiHarness.start();
  await h.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  home = await h.createBranch();
  other = await h.createBranch();
  staff = await h.signedInOperator({ assignments: [{ permissions: BOTH, branchId: home }] });
  elsewhere = await h.signedInOperator({ assignments: [{ permissions: BOTH, branchId: other }] });
});

afterAll(async () => {
  await h?.close();
});

const newBody = (changes: Record<string, unknown> = {}) => ({
  username: `member${++counter}`,
  displayName: `Member ${counter}`,
  temporaryPassword: TEMPORARY,
  consent: true,
  homeBranchId: home,
  ...changes,
});

const create = (body: unknown, as = staff, headers: Record<string, string> = {}) =>
  h.request('POST', '/customers', { token: as.token, body, headers });

async function member(changes: Record<string, unknown> = {}) {
  const reply = await create(newBody(changes));
  expect(reply.status, reply.text).toBe(201);
  return reply.json as { id: string; version: number; username: string; displayName: string };
}

const act = (
  id: string,
  action: 'disable' | 'enable' | 'reset-password',
  body: unknown,
  as = staff,
  headers: Record<string, string> = {},
) => h.request('POST', `/customers/${id}/${action}`, { token: as.token, body, headers });

const outcome = (reply: ApiReply) => [reply.status, reply.json?.code];
const fieldsOf = (reply: ApiReply) => reply.json?.errors;

/** The server clock of the harness stands still, so entries are ordered by action name, not time. */
const audits = (id: string) =>
  h.query(
    `SELECT action, actor_type, actor_id, branch_id, changes, reason FROM audit_log
     WHERE entity_type = 'customer' AND entity_id = $1 ORDER BY action`,
    [id],
  );

const stored = async (id: string) =>
  (await h.query('SELECT * FROM customers WHERE id = $1', [id]))[0] as {
    password_hash: string;
    must_change_password: boolean;
    consent_at: Date | null;
    status: string;
    version: number;
  };

async function openSession(customerId: string, status: 'active' | 'pending'): Promise<string> {
  const number = ++counter;
  const [station] = await h.query(
    `INSERT INTO stations (id, branch_id, number, name)
     VALUES (uuidv7(), $1, $2, $3) RETURNING id`,
    [home, number, `PC-${number}`],
  );
  const [row] = await h.query(
    `INSERT INTO sessions (id, branch_id, station_id, customer_id, status, pending_since,
                           started_by, boot_id)
     VALUES (uuidv7(), $1, $2, $3, $4, CASE WHEN $4 = 'pending' THEN now() END, 'pc', $5)
     RETURNING id`,
    [home, station?.id, customerId, status, randomUUID()],
  );
  return row?.id as string;
}

describe('creating a member', () => {
  it('records consent, asks for a new password at the first sign-in and audits it', async () => {
    const body = newBody();
    const reply = await create(body);
    expect(reply.status).toBe(201);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(reply.json).toEqual({
      id: expect.any(String) as string,
      kind: 'member',
      username: body.username,
      displayName: body.displayName,
      status: 'active',
      mustChangePassword: true,
      consentAt: expect.any(String) as string,
      homeBranchId: home,
      createdAt: expect.any(String) as string,
      version: 1,
    });
    const id = reply.json?.id as string;
    const row = await stored(id);
    expect(row.password_hash.startsWith('$argon2id$')).toBe(true);
    expect(await verify(row.password_hash, TEMPORARY)).toBe(true);
    expect(row.consent_at).not.toBeNull();
    const [entry] = await audits(id);
    expect(entry).toMatchObject({
      action: 'customer.created',
      actor_type: 'operator',
      actor_id: staff.id,
      branch_id: home,
    });
    expect((entry?.changes as Record<string, unknown>).actorBranchIds).toEqual({ new: [home] });
  });

  it('records no branches for an operator of all branches', async () => {
    const owner = await h.signedInOperator({ assignments: [{ permissions: BOTH }] });
    const reply = await create(newBody({ homeBranchId: other }), owner);
    expect(reply.status).toBe(201);
    const [entry] = await audits(reply.json?.id as string);
    expect(entry?.branch_id).toBe(other);
    expect((entry?.changes as Record<string, unknown>).actorBranchIds).toEqual({ new: [] });
  });

  it('takes 8 characters and no fewer', async () => {
    expect((await create(newBody({ temporaryPassword: 'qzkvwmxj' }))).status).toBe(201);
    const short = await create(newBody({ temporaryPassword: 'qzkvwmx' }));
    expect(outcome(short)).toEqual([400, 'validation_failed']);
    expect(fieldsOf(short)).toEqual([{ pointer: '/temporaryPassword', code: 'too_small' }]);
    const long = await create(newBody({ temporaryPassword: 'a'.repeat(129) }));
    expect(fieldsOf(long)).toEqual([{ pointer: '/temporaryPassword', code: 'too_big' }]);
  });

  it('refuses a common password, the username and the display name', async () => {
    for (const changes of [
      { temporaryPassword: 'password' },
      { temporaryPassword: '12345678' },
      { username: 'sameasname1', temporaryPassword: 'SameAsName1' },
      { displayName: 'Juan Dela Cruz', temporaryPassword: 'juan dela cruz' },
    ]) {
      const reply = await create(newBody(changes));
      expect(fieldsOf(reply)).toEqual([
        { pointer: '/temporaryPassword', code: 'password_too_weak' },
      ]);
    }
  });

  it('refuses no consent, padded or doubled spaces, and unknown fields', async () => {
    for (const changes of [
      { consent: false },
      { displayName: ' Padded' },
      { displayName: 'Padded ' },
      { displayName: 'Two  Spaces' },
      { username: 'has space' },
      { kind: 'guest' },
    ]) {
      expect(outcome(await create(newBody(changes)))).toEqual([400, 'validation_failed']);
    }
  });

  it('keeps usernames unique ignoring case', async () => {
    const first = await member();
    const reply = await create(newBody({ username: first.username.toUpperCase() }));
    expect(outcome(reply)).toEqual([409, 'username_taken']);
  });

  it('creates once per idempotency key', async () => {
    const body = newBody();
    const key = { 'idempotency-key': randomUUID() };
    const first = await create(body, staff, key);
    const again = await create(body, staff, key);
    expect([first.status, again.status]).toEqual([201, 201]);
    expect(again.text).toBe(first.text);
    expect(await audits(first.json?.id as string)).toHaveLength(1);
    const reused = await create({ ...body, temporaryPassword: SECOND }, staff, key);
    expect(outcome(reused)).toEqual([422, 'idempotency_key_reused']);
    const missing = await create(newBody(), staff, { 'idempotency-key': '' });
    expect(outcome(missing)).toEqual([400, 'idempotency_key_missing']);
  });

  it('rule-10 needs the permission in the home branch given', async () => {
    expect(outcome(await create(newBody({ homeBranchId: other })))).toEqual([404, 'not_found']);
    const viewer = await h.signedInOperator({
      assignments: [{ permissions: ['customers.view'] }],
    });
    expect(outcome(await create(newBody(), viewer))).toEqual([403, 'forbidden']);
  });

  it('refuses an archived branch', async () => {
    const archived = await h.createBranch('archived');
    const owner = await h.signedInOperator({ assignments: [{ permissions: BOTH }] });
    const reply = await create(newBody({ homeBranchId: archived }), owner);
    expect(fieldsOf(reply)).toEqual([{ pointer: '/homeBranchId', code: 'invalid_value' }]);
  });
});

describe('listing and reading', () => {
  it('searches the start of the name, ignoring case, and leaves guests out', async () => {
    const found = await member({ username: 'zebra_one', displayName: 'Quokka Person' });
    const second = await member({ username: 'zebraXtwo', displayName: 'Another' });
    const [guest] = await h.query(
      `INSERT INTO customers (id, home_branch_id, kind, display_name)
       VALUES (uuidv7(), $1, 'guest', 'Zebra Guest') RETURNING id`,
      [home],
    );
    const ids = async (query: string) => {
      const reply = await h.request('GET', `/customers?${query}`, { token: staff.token });
      expect(reply.status, reply.text).toBe(200);
      return (reply.json?.items as { id: string }[]).map((c) => c.id);
    };
    expect(await ids('q=ZEBRA')).toEqual([found.id, second.id]);
    expect(await ids('q=quok')).toEqual([found.id]);
    // `_` and `%` are plain characters.
    expect(await ids('q=zebra_')).toEqual([found.id]);
    expect(await ids(`q=${encodeURIComponent('%')}`)).toEqual([]);
    expect(await ids('q=zebra&status=disabled')).toEqual([]);

    const page = await h.request('GET', '/customers?q=zebra&limit=1', { token: staff.token });
    const cursor = (page.json?.page as { nextCursor: string }).nextCursor;
    expect(await ids(`q=zebra&limit=1&cursor=${cursor}`)).toEqual([second.id]);

    const read = await h.request('GET', `/customers/${guest?.id as string}`, {
      token: staff.token,
    });
    expect(read.json).toMatchObject({ kind: 'guest' });
    expect(read.json).not.toHaveProperty('username');
    // A guest is not a member: nothing changes it here.
    const reply = await act(guest?.id as string, 'disable', { version: 1, reason: 'test' });
    expect(outcome(reply)).toEqual([404, 'not_found']);
  });

  it('answers 404 for an unknown or malformed id', async () => {
    for (const id of [randomUUID(), 'nothing']) {
      const reply = await h.request('GET', `/customers/${id}`, { token: staff.token });
      expect(outcome(reply)).toEqual([404, 'not_found']);
    }
  });
});

describe('staff of another branch (ADR 0027)', () => {
  it('views, renames, resets, disables and enables a member, audited with both branches', async () => {
    const m = await member();
    const get = await h.request('GET', `/customers/${m.id}`, { token: elsewhere.token });
    expect(get.status).toBe(200);
    const list = await h.request('GET', `/customers?q=${m.username}`, { token: elsewhere.token });
    expect(list.text).toContain(m.id);

    const renamed = await h.request('PATCH', `/customers/${m.id}`, {
      token: elsewhere.token,
      body: { version: 1, displayName: 'New Name' },
    });
    expect(renamed.json).toMatchObject({ displayName: 'New Name', version: 2 });
    const reset = await act(
      m.id,
      'reset-password',
      { version: 2, temporaryPassword: SECOND },
      elsewhere,
    );
    expect(reset.status, reset.text).toBe(200);
    const off = await act(m.id, 'disable', { version: 3, reason: 'asked to' }, elsewhere);
    expect(off.json).toMatchObject({ status: 'disabled', version: 4 });
    const on = await act(m.id, 'enable', { version: 4, reason: 'asked again' }, elsewhere);
    expect(on.json).toMatchObject({ status: 'active', version: 5 });

    const entries = (await audits(m.id)).filter((e) => e.action !== 'customer.created');
    expect(entries.map((e) => e.action)).toEqual([
      'customer.disabled',
      'customer.enabled',
      'customer.password_reset',
      'customer.updated',
    ]);
    for (const entry of entries) {
      expect(entry).toMatchObject({ actor_id: elsewhere.id, branch_id: home });
      expect((entry.changes as Record<string, unknown>).actorBranchIds).toEqual({ new: [other] });
    }
  });
});

describe('permissions', () => {
  it('rule-10 refuses every member route without its permission', async () => {
    const m = await member();
    const viewer = await h.signedInOperator({
      assignments: [{ permissions: ['customers.view'], branchId: home }],
    });
    const manager = await h.signedInOperator({
      assignments: [{ permissions: ['customers.manage'], branchId: home }],
    });
    for (const action of ['disable', 'enable'] as const) {
      const reply = await act(m.id, action, { version: 1, reason: 'no' }, viewer);
      expect(outcome(reply)).toEqual([403, 'forbidden']);
    }
    const reset = await act(
      m.id,
      'reset-password',
      { version: 1, temporaryPassword: SECOND },
      viewer,
    );
    expect(outcome(reset)).toEqual([403, 'forbidden']);
    const rename = await h.request('PATCH', `/customers/${m.id}`, {
      token: viewer.token,
      body: { version: 1, displayName: 'No' },
    });
    expect(outcome(rename)).toEqual([403, 'forbidden']);
    for (const path of ['/customers', `/customers/${m.id}`]) {
      const reply = await h.request('GET', path, { token: manager.token });
      expect(outcome(reply)).toEqual([403, 'forbidden']);
    }
    expect((await stored(m.id)).version).toBe(1);
  });
});

describe('changing a member', () => {
  it('refuses an older version', async () => {
    const m = await member();
    const reply = await h.request('PATCH', `/customers/${m.id}`, {
      token: staff.token,
      body: { version: 7, displayName: 'Late' },
    });
    expect(outcome(reply)).toEqual([409, 'stale_version']);
    const off = await act(m.id, 'disable', { version: 7, reason: 'late' });
    expect(outcome(off)).toEqual([409, 'stale_version']);
  });

  it('sets a temporary password once per key and checks it against the names', async () => {
    const m = await member({ username: 'resetme01' });
    await h.query('UPDATE customers SET must_change_password = false WHERE id = $1', [m.id]);
    const weak = await act(m.id, 'reset-password', {
      version: 1,
      temporaryPassword: 'ResetMe01',
    });
    expect(fieldsOf(weak)).toEqual([{ pointer: '/temporaryPassword', code: 'password_too_weak' }]);

    const key = { 'idempotency-key': randomUUID() };
    const body = { version: 1, temporaryPassword: SECOND };
    const first = await act(m.id, 'reset-password', body, staff, key);
    const again = await act(m.id, 'reset-password', body, staff, key);
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(again.json).toMatchObject({ version: 2, mustChangePassword: true });
    expect(await verify((await stored(m.id)).password_hash, SECOND)).toBe(true);
    expect(await audits(m.id)).toHaveLength(2);
  });

  it('refuses to disable or enable twice', async () => {
    const m = await member();
    expect(outcome(await act(m.id, 'enable', { version: 1, reason: 'x' }))).toEqual([
      409,
      'member_not_disabled',
    ]);
    expect((await act(m.id, 'disable', { version: 1, reason: 'x' })).status).toBe(200);
    expect(outcome(await act(m.id, 'disable', { version: 2, reason: 'x' }))).toEqual([
      409,
      'member_disabled',
    ]);
  });
});

describe('disabling ends the session', () => {
  it.each(['active', 'pending'] as const)('ends the %s session once', async (status) => {
    const m = await member();
    const sessionId = await openSession(m.id, status);
    const bystander = await openSession((await member()).id, 'active');
    const key = { 'idempotency-key': randomUUID() };
    const body = { version: 1, reason: 'rules broken' };
    expect((await act(m.id, 'disable', body, staff, key)).status).toBe(200);
    expect((await act(m.id, 'disable', body, staff, key)).status).toBe(200);

    const rows = await h.query(
      `SELECT id, status, end_reason, ended_at >= started_at AS ordered, version
       FROM sessions WHERE id = ANY($1) ORDER BY started_at`,
      [[sessionId, bystander]],
    );
    expect(rows).toEqual([
      {
        id: sessionId,
        status: 'ended',
        end_reason: 'member_disabled',
        ordered: true,
        version: 2,
      },
      expect.objectContaining({ id: bystander, status: 'active' }),
    ]);
    expect(
      await h.query('SELECT type, end_reason FROM session_events WHERE session_id = $1', [
        sessionId,
      ]),
    ).toEqual([{ type: 'ended', end_reason: 'member_disabled' }]);
    const entry = (await audits(m.id)).find((e) => e.action === 'customer.disabled');
    expect(entry).toMatchObject({ action: 'customer.disabled', reason: 'rules broken' });
    expect(entry?.changes).toMatchObject({
      endedSessionsCount: { new: 1 },
      endedSessionId: { new: sessionId },
    });
  });
});

describe('a password reset ends the session', () => {
  it.each(['active', 'pending'] as const)('rule-10 ends the %s session once', async (status) => {
    const m = await member();
    const sessionId = await openSession(m.id, status);
    const key = { 'idempotency-key': randomUUID() };
    const body = { version: 1, temporaryPassword: SECOND };
    expect((await act(m.id, 'reset-password', body, elsewhere, key)).status).toBe(200);
    expect((await act(m.id, 'reset-password', body, elsewhere, key)).status).toBe(200);

    expect(
      await h.query('SELECT status, end_reason, version FROM sessions WHERE id = $1', [sessionId]),
    ).toEqual([{ status: 'ended', end_reason: 'password_reset', version: 2 }]);
    expect(
      await h.query('SELECT type, end_reason FROM session_events WHERE session_id = $1', [
        sessionId,
      ]),
    ).toEqual([{ type: 'ended', end_reason: 'password_reset' }]);
    const entries = (await audits(m.id)).filter((e) => e.action === 'customer.password_reset');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actor_id: elsewhere.id, branch_id: home });
    expect(entries[0]?.changes).toMatchObject({
      endedSessionsCount: { new: 1 },
      endedSessionId: { new: sessionId },
    });
  });
});

describe('the hashing lane of staff', () => {
  it('leaves sign-in working when it is full', async () => {
    const hasher = h.app.get(PasswordHasher);
    let done = false;
    // One running and as many as may wait (AUTH_HASH_QUEUE_MAX, 32), refilled until the end, so the
    // lane stays full for as long as the requests take.
    const feeders = Array.from({ length: 33 }, async () => {
      while (!done) await hasher.hashAdministrative(TEMPORARY);
    });
    try {
      expect(outcome(await create(newBody()))).toEqual([429, 'rate_limited']);
      const signedIn = await h.signIn(await h.createOperator());
      expect(signedIn.token).toBeTruthy();
      expect(outcome(await create(newBody()))).toEqual([429, 'rate_limited']);
    } finally {
      done = true;
      await Promise.all(feeders);
    }
  });

  it('refuses a taken name or an old version without hashing', async () => {
    const m = await member();
    const hasher = h.app.get(PasswordHasher);
    const spy = vi.spyOn(hasher, 'hashAdministrative');
    const taken = await create(newBody({ username: m.username }));
    const stale = await act(m.id, 'reset-password', { version: 9, temporaryPassword: SECOND });
    const unknown = await act(randomUUID(), 'reset-password', {
      version: 1,
      temporaryPassword: SECOND,
    });
    expect([outcome(taken), outcome(stale), outcome(unknown)]).toEqual([
      [409, 'username_taken'],
      [409, 'stale_version'],
      [404, 'not_found'],
    ]);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('secrets', () => {
  it('keeps passwords and hashes out of responses, logs, the audit and stored replays', async () => {
    const created = await create(newBody());
    const id = created.json?.id as string;
    const reset = await act(id, 'reset-password', { version: 1, temporaryPassword: SECOND });
    const read = await h.request('GET', `/customers/${id}`, { token: staff.token });
    const list = await h.request('GET', '/customers', { token: staff.token });
    const kept = await h.query(
      `SELECT response_body::text AS t FROM idempotency_keys
       UNION ALL SELECT changes::text FROM audit_log`,
    );
    const everything = [
      created.text,
      reset.text,
      read.text,
      list.text,
      h.capture.raw.join(''),
      ...kept.map((k) => k.t as string),
    ].join('\n');
    for (const secret of [TEMPORARY, SECOND, '$argon2']) {
      expect(everything).not.toContain(secret);
    }
  });
});
