import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { PermissionKey } from '@club/contracts';
import { verify } from '@node-rs/argon2';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { operationsOf } from '../../src/auth/permissions/contract-operations.js';
import { ApiHarness, PASSWORD, type ApiReply, type SignedIn } from './api-harness.js';

/**
 * P2-09 acceptance, written from docs/architecture/13-phase-2-tasks.md, ADRs 0024 and 0027, Q35 and
 * the contract, not from the members module. Every password here is made up.
 */

const TEMP = 'fake-temp-pass-one';
const TEMP2 = 'fake-temp-pass-two';
const BOTH: readonly PermissionKey[] = ['customers.view', 'customers.manage'];

// ------------------------------------------------------------------ the contract

const document = JSON.parse(
  readFileSync(createRequire(import.meta.url).resolve('@club/contracts/openapi.json'), 'utf8'),
) as {
  paths: Record<
    string,
    Record<
      string,
      {
        operationId?: string;
        description?: string;
        responses: Record<string, { content?: Record<string, { schema: { $ref: string } }> }>;
      }
    >
  >;
};
const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
addFormats.default(ajv);
ajv.addVocabulary(Object.keys(document));
ajv.addSchema(document, 'api');

const contractOps = Object.values(document.paths).flatMap((p) => Object.values(p));

function assertContractBody(operationId: string, status: number, body: unknown): void {
  const op = contractOps.find((o) => o.operationId === operationId);
  const ref = op?.responses[String(status)]?.content?.['application/json']?.schema.$ref;
  expect(ref, `${operationId} ${status}`).toBeDefined();
  const validate = ajv.getSchema(`api${ref as string}`);
  expect(validate).toBeDefined();
  expect({ valid: validate?.(body), errors: validate?.errors }).toEqual({
    valid: true,
    errors: null,
  });
}

// ------------------------------------------------------------------ set-up

let h: ApiHarness;
let home: string;
let second: string;
let third: string;
let owner: SignedIn;
let staff: SignedIn;
let n = 0;

beforeAll(async () => {
  h = await ApiHarness.start();
  await h.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Fake Test Club')`);
  home = await h.createBranch();
  second = await h.createBranch();
  third = await h.createBranch();
  owner = await h.signedInOperator({ assignments: [{ permissions: BOTH }] });
  staff = await h.signedInOperator({ assignments: [{ permissions: BOTH, branchId: home }] });
});

afterAll(async () => {
  await h?.close();
});

interface Member {
  id: string;
  version: number;
  username: string;
  displayName: string;
}

const bodyFor = (changes: Record<string, unknown> = {}) => {
  const i = ++n;
  return {
    username: `acc-member-${i}`,
    displayName: `Acceptance Member ${i}`,
    temporaryPassword: TEMP,
    consent: true,
    homeBranchId: home,
    ...changes,
  };
};

const post = (path: string, body: unknown, as = staff, key: string = randomUUID()) =>
  h.request('POST', path, { token: as.token, body, headers: { 'idempotency-key': key } });
const create = (body: unknown, as = staff, key?: string) => post('/customers', body, as, key);
const get = (path: string, as = staff) => h.request('GET', path, { token: as.token });
const patch = (id: string, body: unknown, as = staff) =>
  h.request('PATCH', `/customers/${id}`, { token: as.token, body });

async function member(changes: Record<string, unknown> = {}): Promise<Member> {
  const reply = await create(bodyFor(changes));
  expect(reply.status, reply.text).toBe(201);
  return reply.json as unknown as Member;
}

const outcome = (r: ApiReply) => [r.status, r.json?.code];
const one = async (sql: string, values: unknown[] = []) => (await h.query(sql, values))[0];
const count = async (sql: string, values: unknown[] = []) =>
  Number((await one(sql, values))?.n ?? 0);
const row = (id: string) => one('SELECT * FROM customers WHERE id = $1', [id]);
const audits = (id: string, action?: string) =>
  h.query(
    `SELECT * FROM audit_log WHERE entity_type = 'customer' AND entity_id = $1
       AND ($2::text IS NULL OR action = $2)`,
    [id, action ?? null],
  );
const changesOf = (entry: Record<string, unknown> | undefined) =>
  entry?.changes as Record<string, { old?: unknown; new?: unknown }>;

async function openSession(
  customerId: string,
  status: 'active' | 'pending' | 'suspended',
): Promise<string> {
  const number = ++n;
  const station = await one(
    `INSERT INTO stations (id, branch_id, number, name)
     VALUES (uuidv7(), $1, $2, $3) RETURNING id`,
    [home, number, `ACC-${number}`],
  );
  const session = await one(
    `INSERT INTO sessions (id, branch_id, station_id, customer_id, status, pending_since,
                           started_by, boot_id)
     VALUES (uuidv7(), $1, $2, $3, $4, CASE WHEN $4 = 'pending' THEN now() END, 'pc', $5)
     RETURNING id`,
    [home, station?.id, customerId, status, randomUUID()],
  );
  return session?.id as string;
}
const sessionRow = (id: string) => one('SELECT * FROM sessions WHERE id = $1', [id]);

/** Every write of an existing member, by name, with a body that would succeed. */
const WRITES = (m: { id: string; version: number }, as: SignedIn) =>
  [
    ['update', () => patch(m.id, { version: m.version, displayName: 'Should Not Happen' }, as)],
    [
      'reset',
      () =>
        post(
          `/customers/${m.id}/reset-password`,
          { version: m.version, temporaryPassword: TEMP2 },
          as,
        ),
    ],
    [
      'disable',
      () => post(`/customers/${m.id}/disable`, { version: m.version, reason: 'denied' }, as),
    ],
    [
      'enable',
      () => post(`/customers/${m.id}/enable`, { version: m.version, reason: 'denied' }, as),
    ],
  ] as const;

async function everyRoute(as: SignedIn, m: Member) {
  return [
    ['list', await get('/customers', as)],
    ['get', await get(`/customers/${m.id}`, as)],
    ['create', await create(bodyFor(), as)],
    ...(await Promise.all(WRITES(m, as).map(async ([name, call]) => [name, await call()]))),
  ] as [string, ApiReply][];
}

// ------------------------------------------------------------------ tests

describe('rule-10 who may use the member routes', () => {
  it.each([
    ['holds nothing', []],
    [
      'holds only other permissions',
      [{ permissions: ['operators.view', 'operators.manage', 'hosts.view'] as PermissionKey[] }],
    ],
  ])('rule-10 an operator who %s gets 403 on all seven', async (_name, assignments) => {
    const m = await member();
    const before = await row(m.id);
    const as = await h.signedInOperator({ assignments });
    for (const [name, reply] of await everyRoute(as, m)) {
      expect([name, ...outcome(reply)]).toEqual([name, 403, 'forbidden']);
      expect(reply.text).not.toContain(m.username);
    }
    expect(await row(m.id)).toEqual(before);
  });

  it('rule-10 a permission held only in an archived branch is not "any branch"', async () => {
    const m = await member();
    const archived = await h.createBranch('archived');
    const as = await h.signedInOperator({
      assignments: [{ permissions: BOTH, branchId: archived }],
    });
    for (const [name, reply] of await everyRoute(as, m)) {
      expect([name, reply.status]).toEqual([name, 403]);
    }
    expect((await row(m.id))?.version).toBe(1);
  });

  it('rule-10 without a token every route is 401', async () => {
    const m = await member();
    const nobody = { id: '', username: '', token: 'not-a-token' };
    for (const [name, reply] of await everyRoute(nobody, m)) {
      expect([name, reply.status]).toEqual([name, 401]);
    }
  });

  it('rule-10 an operator who must change their password is refused', async () => {
    const m = await member();
    const op = await h.createOperator({
      assignments: [{ permissions: BOTH }],
      mustChangePassword: true,
    });
    const as = await h.signIn(op);
    for (const [name, reply] of await everyRoute(as, m)) {
      expect([name, ...outcome(reply)]).toEqual([name, 403, 'password_change_required']);
    }
  });

  it('rule-10 a permission taken away after sign-in stops counting at once', async () => {
    const m = await member();
    const as = await h.signedInOperator({ assignments: [{ permissions: BOTH, branchId: second }] });
    expect((await get(`/customers/${m.id}`, as)).status).toBe(200);
    await h.query('DELETE FROM operator_assignments WHERE operator_id = $1', [as.id]);
    await h.query('UPDATE operators SET auth_version = auth_version + 1 WHERE id = $1', [as.id]);
    for (const [name, reply] of await everyRoute(as, m)) {
      expect([name, reply.status >= 400 && reply.status < 404]).toEqual([name, true]);
    }
    expect((await row(m.id))?.version).toBe(1);
  });

  it('rule-10 creating needs customers.manage in the home branch, view elsewhere is not enough', async () => {
    const as = await h.signedInOperator({
      assignments: [
        { permissions: ['customers.manage'], branchId: second },
        { permissions: ['customers.view'], branchId: home },
      ],
    });
    const body = bodyFor();
    const reply = await create(body, as);
    expect(outcome(reply)).toEqual([404, 'not_found']);
    expect(
      await count('SELECT count(*) AS n FROM customers WHERE username = $1', [body.username]),
    ).toBe(0);
    expect((await create(bodyFor({ homeBranchId: second }), as)).status).toBe(201);
  });

  it('rule-10 (ADR 0027) only the six member operations are any-branch', () => {
    const described = contractOps
      .filter((op) => op.description?.includes('held in any branch is enough'))
      .map((op) => op.operationId)
      .sort();
    const enforced = operationsOf(document)
      .filter((op) => op.access.kind === 'permission' && op.access.anyBranch === true)
      .map((op) => op.operationId)
      .sort();
    expect(enforced).toEqual([
      'disableCustomer',
      'enableCustomer',
      'getCustomer',
      'listCustomers',
      'resetCustomerPassword',
      'updateCustomer',
    ]);
    expect(enforced).toEqual(described);
  });
});

describe('ADR 0027 the audit entry', () => {
  it('lists every branch in which the operator holds customers.manage, and no other', async () => {
    const as = await h.signedInOperator({
      assignments: [
        { permissions: ['customers.manage'], branchId: second },
        { permissions: BOTH, branchId: third },
        { permissions: ['customers.view'], branchId: home },
      ],
    });
    const m = await member();
    expect((await patch(m.id, { version: 1, displayName: 'Audited Name' }, as)).status).toBe(200);
    const [entry] = await audits(m.id, 'customer.updated');
    expect(entry).toMatchObject({ actor_type: 'operator', actor_id: as.id, branch_id: home });
    expect(changesOf(entry).actorBranchIds?.new).toEqual([second, third].sort());
    expect(changesOf(entry).displayName).toEqual({ old: m.displayName, new: 'Audited Name' });
    expect(entry?.occurred_at).toBeTruthy();
  });

  it('writes one entry with the reason for disable and for enable', async () => {
    const m = await member();
    await post(`/customers/${m.id}/disable`, { version: 1, reason: 'broke a rule' });
    await post(`/customers/${m.id}/enable`, { version: 2, reason: 'forgiven' });
    for (const [action, reason] of [
      ['customer.disabled', 'broke a rule'],
      ['customer.enabled', 'forgiven'],
    ] as const) {
      const entries = await audits(m.id, action);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ reason, actor_id: staff.id, branch_id: home });
      expect(changesOf(entries[0]).actorBranchIds?.new).toEqual([home]);
    }
  });

  it('refuses a reason that looks like a secret and changes nothing', async () => {
    const m = await member();
    const session = await openSession(m.id, 'active');
    const reply = await post(`/customers/${m.id}/disable`, {
      version: 1,
      reason: 'Bearer fake.not.a.token',
    });
    expect(outcome(reply)).toEqual([422, 'reason_not_allowed']);
    expect(await row(m.id)).toMatchObject({ status: 'active', version: 1 });
    expect((await sessionRow(session))?.status).toBe('active');
    expect(await audits(m.id, 'customer.disabled')).toHaveLength(0);
  });
});

describe('rule-11 names that look like secrets or personal data', () => {
  // A member may well choose a phone number as a user name. None of these may end in a 500.
  it.each([
    ['a phone number as user name', { username: '09170000000' }],
    ['a card-length number as user name', { username: '4000000000000002' }],
    ['a 40 character user name with digits', { username: `fake1${'abcde'.repeat(7)}` }],
    ['a token-shaped user name', { username: 'eyJfake.fake.fake' }],
    ['an e-mail address as display name', { displayName: 'fake@example.com' }],
    ['a phone number as display name', { displayName: '+63 917 000 0000' }],
    ['a 40 character display name with digits', { displayName: `Fake1${'abcde'.repeat(7)}` }],
    ['the word password as display name', { displayName: 'Password' }],
    ['a bearer-like display name', { displayName: 'Bearer Fake' }],
  ])('creates and changes a member with %s', async (_name, changes) => {
    const reply = await create(bodyFor(changes));
    expect([reply.status, reply.json?.code]).toEqual([201, undefined]);
    assertContractBody('createCustomer', 201, reply.json);
    const id = reply.json?.id as string;
    expect(await audits(id, 'customer.created')).toHaveLength(1);
    const renamed = await patch(id, { version: 1, displayName: 'Plain Fake' });
    expect([renamed.status, renamed.json?.code]).toEqual([200, undefined]);
    const back = await patch(id, {
      version: 2,
      displayName: (changes as { displayName?: string }).displayName ?? 'Other Fake',
    });
    expect([back.status, back.json?.code]).toEqual([200, undefined]);
    const off = await post(`/customers/${id}/disable`, { version: 3, reason: 'fake reason' });
    expect([off.status, off.json?.code]).toEqual([200, undefined]);
  });
});

describe('rule-11 double submits and simultaneous requests', () => {
  it('rule-11 one username is created once under simultaneous submits of different keys', async () => {
    const name = `race-${++n}`;
    const replies = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        create(bodyFor({ username: i % 2 ? name.toUpperCase() : name })),
      ),
    );
    const made = replies.filter((r) => r.status === 201);
    expect(made).toHaveLength(1);
    for (const reply of replies.filter((r) => r.status !== 201)) {
      expect(outcome(reply)).toEqual([409, 'username_taken']);
    }
    expect(
      await count('SELECT count(*) AS n FROM customers WHERE lower(username) = $1', [name]),
    ).toBe(1);
    expect(
      await count(
        `SELECT count(*) AS n FROM audit_log
         WHERE action = 'customer.created' AND lower(changes->'username'->>'new') = $1`,
        [name],
      ),
    ).toBe(1);
  });

  it('rule-11 the same key sent at once makes one member', async () => {
    const body = bodyFor();
    const key = randomUUID();
    const replies = await Promise.all(Array.from({ length: 6 }, () => create(body, staff, key)));
    const made = replies.filter((r) => r.status === 201);
    expect(made.length).toBeGreaterThan(0);
    expect(new Set(made.map((r) => r.text)).size).toBe(1);
    for (const reply of replies.filter((r) => r.status !== 201)) {
      expect(outcome(reply)).toEqual([409, 'idempotency_request_in_progress']);
    }
    expect(
      await count('SELECT count(*) AS n FROM customers WHERE username = $1', [body.username]),
    ).toBe(1);
  });

  it('rule-11 simultaneous disables end the session once', async () => {
    const m = await member();
    const session = await openSession(m.id, 'active');
    const replies = await Promise.all(
      Array.from({ length: 5 }, () =>
        post(`/customers/${m.id}/disable`, { version: 1, reason: 'at once' }),
      ),
    );
    expect(replies.filter((r) => r.status === 200)).toHaveLength(1);
    expect(replies.filter((r) => r.status === 409)).toHaveLength(4);
    expect((await sessionRow(session))?.version).toBe(2);
    expect(
      await count('SELECT count(*) AS n FROM session_events WHERE session_id = $1', [session]),
    ).toBe(1);
    expect(await audits(m.id, 'customer.disabled')).toHaveLength(1);
  });

  it('rule-11 two edits of the same version keep exactly one', async () => {
    const m = await member();
    const replies = await Promise.all(
      ['Edit A', 'Edit B', 'Edit C'].map((displayName) => patch(m.id, { version: 1, displayName })),
    );
    expect(replies.filter((r) => r.status === 200)).toHaveLength(1);
    for (const reply of replies.filter((r) => r.status !== 200)) {
      expect(outcome(reply)).toEqual([409, 'stale_version']);
    }
    expect((await row(m.id))?.version).toBe(2);
    expect(await audits(m.id, 'customer.updated')).toHaveLength(1);
  });

  it('rule-11 a disable key used for another member does not replay', async () => {
    const [a, b] = [await member(), await member()];
    const key = randomUUID();
    const body = { version: 1, reason: 'same key' };
    expect((await post(`/customers/${a.id}/disable`, body, staff, key)).status).toBe(200);
    const reply = await post(`/customers/${b.id}/disable`, body, staff, key);
    expect([reply.status, reply.json?.id]).toEqual([200, b.id]);
    expect((await row(b.id))?.status).toBe('disabled');
  });

  it('rule-11 reusing a key with another reason is 422', async () => {
    const m = await member();
    const key = randomUUID();
    await post(`/customers/${m.id}/disable`, { version: 1, reason: 'first' }, staff, key);
    const reply = await post(
      `/customers/${m.id}/disable`,
      { version: 1, reason: 'second' },
      staff,
      key,
    );
    expect(outcome(reply)).toEqual([422, 'idempotency_key_reused']);
  });
});

describe('rule-10 disabling ends the session', () => {
  it.each(['active', 'pending', 'suspended'] as const)(
    'rule-10 ends a %s session with the reason member_disabled',
    async (status) => {
      const m = await member();
      const session = await openSession(m.id, status);
      const reply = await post(`/customers/${m.id}/disable`, { version: 1, reason: 'ban' });
      expect(reply.status, reply.text).toBe(200);
      const after = await sessionRow(session);
      expect(after).toMatchObject({ status: 'ended', end_reason: 'member_disabled' });
      expect(after?.ended_at).toBeTruthy();
    },
  );

  it('ends a session that started after the server clock stepped back', async () => {
    const m = await member();
    const number = ++n;
    const station = await one(
      `INSERT INTO stations (id, branch_id, number, name)
       VALUES (uuidv7(), $1, $2, $3) RETURNING id`,
      [home, number, `ACC-${number}`],
    );
    await h.query(
      `INSERT INTO sessions (id, branch_id, station_id, customer_id, status, started_at,
                             started_by, boot_id)
       VALUES (uuidv7(), $1, $2, $3, 'active', now() + interval '1 hour', 'pc', $4)`,
      [home, station?.id, m.id, randomUUID()],
    );
    const reply = await post(`/customers/${m.id}/disable`, { version: 1, reason: 'clock' });
    expect(reply.status, reply.text).toBe(200);
  });

  it('leaves an ended session as it was', async () => {
    const m = await member();
    const session = await openSession(m.id, 'active');
    await h.query(
      `UPDATE sessions SET status = 'ended', ended_at = now(), end_reason = 'signed_out',
         version = version + 1 WHERE id = $1`,
      [session],
    );
    const before = await sessionRow(session);
    await post(`/customers/${m.id}/disable`, { version: 1, reason: 'ban' });
    expect(await sessionRow(session)).toEqual(before);
  });
});

describe('Q35 and rule-10 member passwords', () => {
  const passwordErrors = (r: ApiReply) => [r.status, r.json?.errors];

  it.each([
    ['7 characters', 'qzkvwmx', 'too_small'],
    ['4 emoji (8 UTF-16 units)', '\u{1F600}\u{1F601}\u{1F602}\u{1F603}', 'too_small'],
    ['129 characters', 'q'.repeat(129), 'too_big'],
    ['a common password', 'password123', 'password_too_weak'],
    ['a common password in full-width letters', 'ｐａｓｓｗｏｒｄ', 'password_too_weak'],
  ])('Q35 refuses %s on create and on reset', async (_name, temporaryPassword, code) => {
    const expected = [400, [{ pointer: '/temporaryPassword', code }]];
    expect(passwordErrors(await create(bodyFor({ temporaryPassword })))).toEqual(expected);
    const m = await member();
    const reset = await post(`/customers/${m.id}/reset-password`, {
      version: 1,
      temporaryPassword,
    });
    expect(passwordErrors(reset)).toEqual(expected);
    expect((await row(m.id))?.version).toBe(1);
  });

  it('Q35 refuses the username and the display name on reset, in any case', async () => {
    const m = await member({ username: 'Reset.Target.77', displayName: 'Maria Fake Santos' });
    for (const temporaryPassword of ['reset.target.77', 'MARIA FAKE SANTOS']) {
      const reply = await post(`/customers/${m.id}/reset-password`, {
        version: 1,
        temporaryPassword,
      });
      expect(passwordErrors(reply)).toEqual([
        400,
        [{ pointer: '/temporaryPassword', code: 'password_too_weak' }],
      ]);
    }
  });

  it('takes 128 characters and stores an Argon2id hash of the NFKC form', async () => {
    const long = 'zq7-'.repeat(32);
    const a = await member({ temporaryPassword: long });
    expect(await verify((await row(a.id))?.password_hash as string, long)).toBe(true);
    const b = await member({ temporaryPassword: 'ｆａｋｅ－ｗｉｄｅ－ｐａｓｓ' });
    expect(await verify((await row(b.id))?.password_hash as string, 'fake-wide-pass')).toBe(true);
  });

  it('Q35 uses the Argon2id settings of operators', async () => {
    const m = await member();
    expect((await row(m.id))?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  });

  it('asks for a new password again after a reset', async () => {
    const m = await member();
    await h.query('UPDATE customers SET must_change_password = false WHERE id = $1', [m.id]);
    const reply = await post(`/customers/${m.id}/reset-password`, {
      version: 1,
      temporaryPassword: TEMP2,
    });
    expect(reply.json).toMatchObject({ mustChangePassword: true, version: 2 });
    assertContractBody('resetCustomerPassword', 200, reply.json);
    expect(await verify((await row(m.id))?.password_hash as string, TEMP)).toBe(false);
  });
});

describe('rule-10 input and errors', () => {
  it.each([
    ['consent left out', { consent: undefined }],
    ['consent as text', { consent: 'true' }],
    ['a zero width space in the name', { displayName: 'Fake\u200bName' }],
    ['two kinds of space in a row', { displayName: 'Fake \u00a0Name' }],
    ['a name of 101 characters', { displayName: 'x'.repeat(101) }],
    ['a username of 2 characters', { username: 'ab' }],
    ['a username with a letter outside ASCII', { username: 'joséfake' }],
    ['a home branch that is not an id', { homeBranchId: 'main' }],
    ['a status', { status: 'disabled' }],
  ])('refuses %s with 400', async (_name, changes) => {
    const before = await count('SELECT count(*) AS n FROM customers');
    const reply = await create(bodyFor(changes), owner);
    expect(outcome(reply)).toEqual([400, 'validation_failed']);
    expect(await count('SELECT count(*) AS n FROM customers')).toBe(before);
  });

  it('refuses a home branch that does not exist', async () => {
    const reply = await create(bodyFor({ homeBranchId: randomUUID() }), owner);
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect(reply.status).toBeLessThan(500);
  });

  it('names the field when the home branch is left out', async () => {
    const reply = await create(bodyFor({ homeBranchId: undefined }), owner);
    expect(outcome(reply)).toEqual([400, 'validation_failed']);
    // The contract: validation_failed comes with errors.
    expect(reply.json?.errors).toEqual([{ pointer: '/homeBranchId', code: 'required' }]);
  });

  it('does not answer a state that will never change with the retryable code', async () => {
    const m = await member();
    const reply = await post(`/customers/${m.id}/enable`, { version: 1, reason: 'already on' });
    expect(reply.status).toBe(409);
    // The contract: `conflict` means "lost every retry, send it again" and comes with Retry-After.
    if (reply.json?.code === 'conflict') expect(reply.headers.get('retry-after')).not.toBeNull();
  });

  it('refuses a username as the login of nobody else: an operator name is free for a member', async () => {
    const op = await h.createOperator();
    expect((await create(bodyFor({ username: op.username }))).status).toBe(201);
    // And the operator still signs in.
    const login = await h.request('POST', '/auth/login', {
      body: { username: op.username, password: PASSWORD },
    });
    expect(login.status).toBe(200);
  });

  it.each([
    'limit=0',
    'limit=201',
    'status=deleted',
    'cursor=rubbish',
    'q=',
    'q=%00',
    `q=${'x'.repeat(101)}`,
    'sort=name',
  ])('answers 400 to the query %s', async (query) => {
    expect((await get(`/customers?${query}`)).status).toBe(400);
  });

  it('refuses a disable without a reason, or with only spaces, and keeps the member', async () => {
    const m = await member();
    for (const body of [{ version: 1 }, { version: 1, reason: '   ' }, { reason: 'x' }]) {
      expect((await post(`/customers/${m.id}/disable`, body)).status).toBe(400);
    }
    expect((await row(m.id))?.status).toBe('active');
  });

  it('cannot change the username, the status or the branch through PATCH', async () => {
    const m = await member();
    for (const extra of [
      { username: 'other-fake' },
      { status: 'disabled' },
      { homeBranchId: second },
    ]) {
      const reply = await patch(m.id, { version: 1, displayName: 'X Fake', ...extra });
      expect(reply.status).toBe(400);
    }
    expect((await row(m.id))?.version).toBe(1);
  });

  it('has no route that deletes a member', async () => {
    const m = await member();
    const reply = await h.request('DELETE', `/customers/${m.id}`, { token: owner.token });
    expect([404, 405]).toContain(reply.status);
    expect(await row(m.id)).toBeDefined();
  });
});

describe('the contract shapes', () => {
  it('answers every read and write in the contract shape, not to be cached', async () => {
    const m = await member({ displayName: 'Ñandú Fake' });
    const replies = [
      ['getCustomer', await get(`/customers/${m.id}`)],
      ['listCustomers', await get(`/customers?q=${encodeURIComponent('ñAND')}`)],
      ['updateCustomer', await patch(m.id, { version: 1, displayName: 'Ñandú Two' })],
      [
        'disableCustomer',
        await post(`/customers/${m.id}/disable`, { version: 2, reason: 'shape' }),
      ],
      ['enableCustomer', await post(`/customers/${m.id}/enable`, { version: 3, reason: 'shape' })],
    ] as const;
    for (const [operationId, reply] of replies) {
      expect([operationId, reply.status]).toEqual([operationId, 200]);
      expect(reply.headers.get('cache-control')).toBe('no-store');
      expect(reply.headers.get('pragma')).toBe('no-cache');
      assertContractBody(operationId, 200, reply.json);
    }
    expect((replies[1][1].json?.items as { id: string }[]).map((c) => c.id)).toEqual([m.id]);
  });

  it('pages through every member once', async () => {
    const made = [];
    for (let i = 0; i < 3; i++) made.push((await member({ username: `pager-${i}` })).id);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const reply = await get(
        `/customers?q=pager-&limit=1${cursor === undefined ? '' : `&cursor=${cursor}`}`,
      );
      expect(reply.status).toBe(200);
      seen.push(...(reply.json?.items as { id: string }[]).map((c) => c.id));
      cursor = (reply.json?.page as { nextCursor?: string }).nextCursor;
    } while (cursor !== undefined && seen.length < 10);
    expect(seen.sort()).toEqual(made.sort());
  });
});

describe('rule-10 no response or log holds a password or hash', () => {
  it('holds for successes, refusals, broken bodies and replays', async () => {
    const MARKER = 'aaaa-marker-aaaa';
    const replies: ApiReply[] = [];
    const key = randomUUID();
    const body = bodyFor({ temporaryPassword: MARKER });
    replies.push(await create(body, staff, key));
    const id = replies[0]?.json?.id as string;
    replies.push(await create(body, staff, key));
    replies.push(await create({ ...body, displayName: 'Changed Fake' }, staff, key));
    replies.push(await create(body)); // username_taken
    replies.push(await create({ ...body, consent: false }));
    replies.push(await create({ ...bodyFor(), temporaryPassword: MARKER, extra: MARKER }));
    replies.push(await create({ ...bodyFor(), temporaryPassword: [MARKER] }));
    replies.push(await create({ ...body, homeBranchId: second }));
    replies.push(
      await post(`/customers/${id}/reset-password`, { version: 9, temporaryPassword: MARKER }),
    );
    replies.push(
      await post(`/customers/${id}/reset-password`, { version: 1, temporaryPassword: MARKER }),
    );
    replies.push(await patch(id, { version: 1, displayName: 'X', temporaryPassword: MARKER }));
    for (const raw of [`{"temporaryPassword":"${MARKER}"`, `"${MARKER}`, MARKER]) {
      const res = await fetch(`${h.base}/customers`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${staff.token}`,
          'idempotency-key': randomUUID(),
        },
        body: raw,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(MARKER);
    }
    replies.push(await get('/customers?limit=200'));
    replies.push(await get(`/customers/${id}`));

    const stored = await h.query(
      `SELECT to_jsonb(a)::text AS t FROM audit_log a
       UNION ALL SELECT to_jsonb(k)::text FROM idempotency_keys k
       UNION ALL SELECT to_jsonb(o)::text FROM outbox_events o`,
    );
    const everything = [
      ...replies.map((r) => r.text),
      h.capture.raw.join(''),
      ...stored.map((s) => s.t as string),
    ].join('\n');
    expect(h.capture.raw.length).toBeGreaterThan(0);
    for (const secret of [MARKER, TEMP, TEMP2, '$argon2', 'passwordHash', 'password_hash']) {
      expect(everything).not.toContain(secret);
    }
  });
});
