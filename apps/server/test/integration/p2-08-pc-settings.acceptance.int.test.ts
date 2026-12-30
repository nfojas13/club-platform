// Acceptance tests of P2-08 (branch PC settings and staff unlock code), written from its criteria, the
// contract and ADRs 0023, 0026 and 0027, not from the builder's code. The one internal seam used is
// LiveHosts, standing in for the host socket, which arrives with P2-10. Every code here is fake.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LiveHosts } from '../../src/modules/devices/index.js';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

const CODE = 'fake-code-aaaa';
const NEXT_CODE = 'fake-code-bbbb';
const WRONG = 'wrong-code-zzzz';

const schema = (name: string) =>
  JSON.parse(
    fs.readFileSync(
      new URL(`../../../../packages/contracts/schemas/${name}.schema.json`, import.meta.url),
      'utf8',
    ),
  ) as { $id: string; $defs: Record<string, unknown> };

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);
ajv.addSchema(schema('common'));
ajv.addSchema(schema('identity'));
const places = schema('places');
ajv.addSchema(places);

function matches(def: string, value: unknown): void {
  const validate = ajv.getSchema(`${places.$id}#/$defs/${def}`) as ValidateFunction;
  expect(validate(value) ? [] : validate.errors, `${def}: ${JSON.stringify(value)}`).toEqual([]);
}

let harness: ApiHarness;
let manager: SignedIn;
let macs = 0;

beforeAll(async () => {
  harness = await ApiHarness.start({ pcConfig: { requestBurst: 100_000 } });
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  manager = await harness.signedInOperator({
    assignments: [{ permissions: ['devices.manage', 'hosts.view'] }],
  });
});

afterAll(async () => {
  await harness?.close();
});

const outcome = (reply: ApiReply) => [reply.status, reply.json?.code];
const path = (branch: string) => `/branches/${branch}/pc-settings`;

const read = (branch: string, as: SignedIn = manager) =>
  harness.request('GET', path(branch), { token: as.token });

async function settings(branch: string) {
  const reply = await read(branch);
  expect(reply.status, reply.text).toBe(200);
  matches('PcSettings', reply.json);
  return reply.json as Record<string, unknown> & { version: number };
}

const patch = (branch: string, body: unknown, as: SignedIn = manager) =>
  harness.request('PATCH', path(branch), { token: as.token, body });

const putCode = (branch: string, body: unknown, as: SignedIn = manager) =>
  harness.request('PUT', `${path(branch)}/staff-code`, { token: as.token, body });

async function setCode(branch: string, staffCode: string) {
  const reply = await putCode(branch, { version: (await settings(branch)).version, staffCode });
  expect(reply.status, reply.text).toBe(200);
  matches('PcSettings', reply.json);
  return reply;
}

const keys = new Map<string, { setupKey: string; codeId: string }>();

/** One setup code per branch: a branch holds at most two. */
async function keyOf(branch: string) {
  const known = keys.get(branch);
  if (known !== undefined) return known;
  const made = await harness.request('POST', `/branches/${branch}/setup-codes`, {
    token: manager.token,
  });
  expect(made.status, made.text).toBe(201);
  const key = {
    setupKey: (made.json?.setupCode as string).split(':').pop() as string,
    codeId: made.json?.id as string,
  };
  keys.set(branch, key);
  return key;
}

/** A PC of the branch with a token and, unless told otherwise, a live socket. */
async function newPc(branch: string, live = true) {
  const { setupKey, codeId } = await keyOf(branch);
  const n = ++macs;
  const macAddress = `02:cc:00:00:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
  const hello = await harness.request('POST', '/devices/hello', {
    body: { setupKey, macAddress, clientVersion: '1.0.0' },
  });
  expect(hello.status, hello.text).toBe(200);
  const bootId = randomUUID();
  const reply = await harness.request('POST', '/devices/token', {
    body: { setupKey, macAddress, bootId, clientVersion: '1.0.0' },
  });
  expect(reply.status, reply.text).toBe(200);
  const id = hello.json?.deviceId as string;
  if (live) harness.app.get(LiveHosts).connected(id, bootId, 'stand-in');
  return {
    id,
    bootId,
    branch,
    codeId,
    token: reply.json?.accessToken as string,
  };
}

type Pc = Awaited<ReturnType<typeof newPc>>;

async function newClub(staffCode: string | null = CODE) {
  const branch = await harness.createBranch();
  if (staffCode !== null) await setCode(branch, staffCode);
  return { branch, pc: await newPc(branch) };
}

const unlock = (pc: Pc, staffCode: string = CODE) => {
  // A test may outlast the 30 s for which a socket counts; a real PC sends heartbeats.
  harness.app.get(LiveHosts).heard(pc.id, 'stand-in');
  return harness.request('POST', '/client/staff-unlock', { token: pc.token, body: { staffCode } });
};

async function wrongTries(pc: Pc, count: number) {
  for (let i = 0; i < count; i++) {
    expect(outcome(await unlock(pc, WRONG))).toEqual([403, 'invalid_staff_code']);
  }
}

/** Database time decides the windows, so the stored tries move into the past instead. */
const passTime = (seconds: number) =>
  harness.query(
    `UPDATE login_attempts SET attempted_at = attempted_at - make_interval(secs => $1)
     WHERE kind = 'staff_unlock'`,
    [seconds],
  );

const audit = (where: string, value: string) =>
  harness.query(`SELECT * FROM audit_log WHERE ${where} = $1 ORDER BY occurred_at, id`, [value]);

/** Every table of the database, and the whole log, must not hold the text. */
async function nowhere(...needles: string[]) {
  const tables = await harness.query(
    `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
     WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`,
  );
  expect(tables.length).toBeGreaterThan(10);
  for (const needle of needles) {
    for (const { name } of tables) {
      const hits = await harness.query(
        `SELECT 1 FROM ${String(name)} t WHERE strpos(t::text, $1) > 0 LIMIT 1`,
        [needle],
      );
      expect(hits, `${String(name)} holds ${needle}`).toEqual([]);
    }
    expect(harness.capture.text).not.toContain(needle);
  }
}

describe('P2-08 branch PC settings', () => {
  it('rule-10 a new branch allows guests, locks after 180 s and has no staff code', async () => {
    const branch = await harness.createBranch();
    expect(await settings(branch)).toMatchObject({
      branchId: branch,
      guestSignInEnabled: true,
      offlineTimeoutSeconds: 180,
      staffCodeSet: false,
    });
  });

  it('rule-10 turns guest sign-in off and on, per branch, keeping the fields not sent', async () => {
    const branch = await harness.createBranch();
    const other = await harness.createBranch();
    const before = await settings(branch);
    const off = await patch(branch, { version: before.version, guestSignInEnabled: false });
    expect(off.status, off.text).toBe(200);
    matches('PcSettings', off.json);
    expect(off.json).toMatchObject({ guestSignInEnabled: false, offlineTimeoutSeconds: 180 });
    expect(off.json?.version as number).toBeGreaterThan(before.version);
    const timed = await patch(branch, { version: off.json?.version, offlineTimeoutSeconds: 240 });
    expect(timed.json).toMatchObject({ guestSignInEnabled: false, offlineTimeoutSeconds: 240 });
    expect(await settings(branch)).toEqual(timed.json);
    expect(await settings(other)).toMatchObject({
      guestSignInEnabled: true,
      offlineTimeoutSeconds: 180,
    });
    const on = await patch(branch, { version: timed.json?.version, guestSignInEnabled: true });
    expect(on.json).toMatchObject({ guestSignInEnabled: true, offlineTimeoutSeconds: 240 });
  });

  it('rule-10 takes an offline timeout of 60 and of 600 seconds', async () => {
    const branch = await harness.createBranch();
    for (const seconds of [60, 600]) {
      const { version } = await settings(branch);
      const reply = await patch(branch, { version, offlineTimeoutSeconds: seconds });
      expect(reply.status, reply.text).toBe(200);
      expect((await settings(branch)).offlineTimeoutSeconds).toBe(seconds);
    }
  });

  it('rule-10 refuses a timeout outside 60 to 600, wrong types and unknown fields', async () => {
    const branch = await harness.createBranch();
    const before = await settings(branch);
    const version = before.version;
    for (const body of [
      { version, offlineTimeoutSeconds: 59 },
      { version, offlineTimeoutSeconds: 601 },
      { version, offlineTimeoutSeconds: 180.5 },
      { version, offlineTimeoutSeconds: '180' },
      { version, offlineTimeoutSeconds: null },
      { version, guestSignInEnabled: 'no' },
      { version, guestSignInEnabled: null },
      { version, staffCode: CODE },
      { version, staffCodeSet: true },
      { guestSignInEnabled: false },
    ]) {
      expect((await patch(branch, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await settings(branch)).toEqual(before);
    await nowhere(CODE);
  });

  it('rule-11 of two changes made from one version only one is applied', async () => {
    const branch = await harness.createBranch();
    const { version } = await settings(branch);
    const replies = await Promise.all([
      patch(branch, { version, offlineTimeoutSeconds: 100 }),
      patch(branch, { version, offlineTimeoutSeconds: 200 }),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(replies.find((r) => r.status === 409)?.json?.code).toBe('stale_version');
    const winner = replies.find((r) => r.status === 200)?.json;
    expect(await settings(branch)).toEqual(winner);
    expect(outcome(await patch(branch, { version, guestSignInEnabled: false }))).toEqual([
      409,
      'stale_version',
    ]);
    expect(outcome(await putCode(branch, { version, staffCode: CODE }))).toEqual([
      409,
      'stale_version',
    ]);
    expect((await settings(branch)).staffCodeSet).toBe(false);
  });

  it('rule-10 does not take a host group of another branch as the default', async () => {
    const branch = await harness.createBranch();
    const other = await harness.createBranch();
    const group = async (of: string) =>
      (
        await harness.query(
          `INSERT INTO host_groups (id, branch_id, name) VALUES (uuidv7(), $1, 'Fake group')
           RETURNING id`,
          [of],
        )
      )[0]?.id as string;
    const mine = await group(branch);
    const theirs = await group(other);
    const before = await settings(branch);
    for (const id of [theirs, randomUUID()]) {
      const reply = await patch(branch, { version: before.version, defaultHostGroupId: id });
      expect([400, 404, 409], reply.text).toContain(reply.status);
    }
    expect(await settings(branch)).toEqual(before);
    const set = await patch(branch, { version: before.version, defaultHostGroupId: mine });
    expect(set.json?.defaultHostGroupId, set.text).toBe(mine);
    const cleared = await patch(branch, { version: set.json?.version, defaultHostGroupId: null });
    expect(cleared.status, cleared.text).toBe(200);
    expect(cleared.json).not.toHaveProperty('defaultHostGroupId');
  });
});

describe('P2-08 the staff code is write-only', () => {
  it('rule-10 takes 8 to 64 characters and refuses shorter and longer ones', async () => {
    const branch = await harness.createBranch();
    const { version } = await settings(branch);
    for (const staffCode of ['', 'fake123', `${'fk'.repeat(32)}f`]) {
      const reply = await putCode(branch, { version, staffCode });
      expect(reply.status, `length ${staffCode.length}`).toBe(400);
      if (staffCode !== '') expect(reply.text).not.toContain(staffCode);
    }
    expect((await putCode(branch, { version })).status).toBe(400);
    expect((await putCode(branch, { staffCode: CODE })).status).toBe(400);
    expect((await settings(branch)).staffCodeSet).toBe(false);
    await setCode(branch, 'fake1234');
    await setCode(branch, 'fk'.repeat(32));
    const pc = await newPc(branch);
    expect((await unlock(pc, 'fk'.repeat(32))).status).toBe(204);
  });

  it('rule-10 is never returned and is stored only as a salted slow hash', async () => {
    const one = await harness.createBranch();
    const two = await harness.createBranch();
    const set = await setCode(one, CODE);
    await setCode(two, CODE);
    expect(set.json?.staffCodeSet).toBe(true);
    for (const text of [set.text, (await read(one)).text]) {
      expect(text).not.toContain(CODE);
      expect(text).not.toContain('argon2');
      expect(Object.keys(JSON.parse(text) as object).sort()).not.toContain('staffCode');
    }
    const hashes = await harness.query(
      'SELECT staff_code_hash AS hash FROM branch_pc_settings WHERE branch_id = ANY($1)',
      [[one, two]],
    );
    expect(hashes).toHaveLength(2);
    for (const { hash } of hashes) expect(hash).toMatch(/^\$argon2id\$/);
    expect(hashes[0]?.hash).not.toBe(hashes[1]?.hash);
    await nowhere(CODE);
  });

  it('rule-10 reaches no log line, table or audit row, whatever becomes of the request', async () => {
    const { branch, pc } = await newClub(null);
    const typed = 'fake-typed-code-cccc';
    const { version } = await settings(branch);
    await putCode(branch, { version, staffCode: typed, extra: 1 });
    await putCode(branch, { version: version + 7, staffCode: typed });
    expect(outcome(await unlock(pc, typed))).toEqual([409, 'staff_code_not_set']);
    await setCode(branch, NEXT_CODE);
    expect(outcome(await unlock(pc, typed))).toEqual([403, 'invalid_staff_code']);
    expect((await unlock(pc, NEXT_CODE)).status).toBe(204);
    const broken = await fetch(`${harness.base}/client/staff-unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${pc.token}` },
      body: `{"staffCode":"${typed}"`,
    });
    expect(broken.status).toBe(400);
    expect(await broken.text()).not.toContain(typed);
    await nowhere(typed, NEXT_CODE);
  });

  it('rule-10 replaces the old code, which then opens nothing', async () => {
    const { branch, pc } = await newClub();
    expect((await unlock(pc)).status).toBe(204);
    await setCode(branch, NEXT_CODE);
    expect(outcome(await unlock(pc))).toEqual([403, 'invalid_staff_code']);
    expect((await unlock(pc, NEXT_CODE)).status).toBe(204);
  });
});

describe('P2-08 the server checks a code typed at a known PC', () => {
  it('rule-10 opens with the right code, with an empty 204 answer', async () => {
    const { pc } = await newClub();
    const reply = await unlock(pc);
    expect([reply.status, reply.text]).toEqual([204, '']);
  });

  it('rule-10 refuses a wrong code, a code in other case and a code with more on it', async () => {
    const { pc } = await newClub();
    for (const typed of [WRONG, CODE.toUpperCase(), `${CODE} `, CODE.slice(0, -1)]) {
      expect(outcome(await unlock(pc, typed)), typed).toEqual([403, 'invalid_staff_code']);
    }
  });

  it('rule-10 does not open a PC with the code of another branch', async () => {
    const mine = await newClub(CODE);
    await newClub(NEXT_CODE);
    expect(outcome(await unlock(mine.pc, NEXT_CODE))).toEqual([403, 'invalid_staff_code']);
  });

  it('rule-10 says so when the branch has no code', async () => {
    const { pc } = await newClub(null);
    expect(outcome(await unlock(pc))).toEqual([409, 'staff_code_not_set']);
  });

  it('rule-10 refuses an empty, too long or malformed request without counting it', async () => {
    const { pc } = await newClub();
    for (const body of [
      {},
      { staffCode: '' },
      { staffCode: 'f'.repeat(65) },
      { staffCode: 12345678 },
      { staffCode: CODE, deviceId: pc.id },
    ]) {
      const reply = await harness.request('POST', '/client/staff-unlock', {
        token: pc.token,
        body,
      });
      expect(reply.status, JSON.stringify(Object.keys(body))).toBe(400);
    }
    await wrongTries(pc, 4);
    expect((await unlock(pc)).status).toBe(204);
  });

  it('rule-10 takes only a device token', async () => {
    await newClub();
    for (const token of [undefined, manager.token, 'x']) {
      const reply = await harness.request('POST', '/client/staff-unlock', {
        ...(token === undefined ? {} : { token }),
        body: { staffCode: CODE },
      });
      expect(outcome(reply)).toEqual([401, 'unauthenticated']);
    }
  });

  it.each([
    ['block', 'device_blocked'],
    ['remove', 'device_removed'],
  ])('rule-10 does not answer a PC after "%s"', async (action, code) => {
    const { branch, pc } = await newClub();
    const [row] = await harness.query('SELECT version FROM devices WHERE id = $1', [pc.id]);
    const done = await harness.request('POST', `/branches/${branch}/devices/${pc.id}/${action}`, {
      token: manager.token,
      body: { version: row?.version },
    });
    expect(done.status, done.text).toBe(200);
    expect(outcome(await unlock(pc))).toEqual([403, code]);
  });

  it('rule-10 does not answer a PC whose setup key is revoked', async () => {
    const { branch, pc } = await newClub();
    const revoked = await harness.request(
      'POST',
      `/branches/${branch}/setup-codes/${pc.codeId}/revoke`,
      { token: manager.token },
    );
    expect(revoked.status).toBe(200);
    expect((await unlock(pc)).status).toBe(401);
  });

  it('rule-11 needs a live socket of the same boot, and flags a second boot', async () => {
    const { branch } = await newClub();
    const offline = await newPc(branch, false);
    expect(outcome(await unlock(offline))).toEqual([409, 'station_offline']);

    const pc = await newPc(branch, false);
    harness.app.get(LiveHosts).connected(pc.id, randomUUID(), 'stand-in');
    expect(outcome(await unlock(pc))).toEqual([409, 'duplicate_device']);
    const [row] = await harness.query('SELECT duplicate_seen_at FROM devices WHERE id = $1', [
      pc.id,
    ]);
    expect(row?.duplicate_seen_at).not.toBeNull();
    harness.app.get(LiveHosts).disconnected(pc.id, 'stand-in');
    expect(outcome(await unlock(pc))).toEqual([409, 'station_offline']);
  });
});

describe('P2-08 tries are limited per PC and per branch', () => {
  it('rule-10 answers 429 after 5 wrong tries at a PC, for the right code too', async () => {
    const { branch, pc } = await newClub();
    const neighbour = await newPc(branch);
    await wrongTries(pc, 5);
    for (const typed of [WRONG, CODE]) {
      const reply = await unlock(pc, typed);
      expect(outcome(reply)).toEqual([429, 'rate_limited']);
      expect(Number(reply.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(Number(reply.headers.get('retry-after'))).toBeLessThanOrEqual(300);
    }
    expect((await unlock(neighbour)).status).toBe(204);
  });

  it('rule-10 counts wrong tries only, so right ones use nothing up', async () => {
    const { pc } = await newClub();
    for (let i = 0; i < 7; i++) expect((await unlock(pc)).status).toBe(204);
    await wrongTries(pc, 4);
    expect((await unlock(pc)).status).toBe(204);
    await wrongTries(pc, 1);
    expect((await unlock(pc)).status).toBe(429);
  });

  it('rule-10 lets the PC try again after 5 minutes, refused tries not adding to them', async () => {
    const { pc } = await newClub();
    await wrongTries(pc, 5);
    await passTime(280);
    for (let i = 0; i < 6; i++) expect((await unlock(pc)).status).toBe(429);
    await passTime(21);
    expect((await unlock(pc)).status).toBe(204);
  });

  it('rule-10 stops every PC of the branch after 20 wrong tries, for 15 minutes', async () => {
    const { branch, pc } = await newClub();
    const elsewhere = await newClub();
    const pcs = [pc, await newPc(branch), await newPc(branch), await newPc(branch)];
    const fresh = await newPc(branch);
    for (const one of pcs.slice(0, 3)) await wrongTries(one, 5);
    await wrongTries(pcs[3] as Pc, 4);
    expect((await unlock(fresh)).status).toBe(204);
    await wrongTries(pcs[3] as Pc, 1);
    expect(outcome(await unlock(fresh))).toEqual([429, 'rate_limited']);
    expect((await unlock(elsewhere.pc)).status).toBe(204);
    // A new code does not reopen the branch while the limit is reached.
    await setCode(branch, NEXT_CODE);
    expect((await unlock(fresh, NEXT_CODE)).status).toBe(429);
    await passTime(890);
    expect((await unlock(fresh, NEXT_CODE)).status).toBe(429);
    await passTime(11);
    expect((await unlock(fresh, NEXT_CODE)).status).toBe(204);
  });

  it('rule-11 tries sent together cannot pass the limit of a PC', async () => {
    const { pc } = await newClub();
    const replies = await Promise.all(Array.from({ length: 15 }, () => unlock(pc, WRONG)));
    const statuses = replies.map((r) => r.status);
    expect(statuses.filter((s) => s === 403).length).toBeLessThanOrEqual(5);
    expect(statuses.filter((s) => s !== 403 && s !== 429)).toEqual([]);
  });

  it('rule-11 tries sent together by many PCs cannot pass the limit of the branch', async () => {
    const { branch, pc } = await newClub();
    const pcs = [pc];
    for (let i = 0; i < 6; i++) pcs.push(await newPc(branch));
    const replies = await Promise.all(
      pcs.flatMap((one) => Array.from({ length: 5 }, () => unlock(one, WRONG))),
    );
    const statuses = replies.map((r) => r.status);
    expect(statuses.filter((s) => s === 403).length).toBeLessThanOrEqual(20);
    expect(statuses.filter((s) => s !== 403 && s !== 429)).toEqual([]);
  });

  it('rule-11 keeps the count in the database, so a restart does not reset it', async () => {
    const { pc } = await newClub();
    await wrongTries(pc, 3);
    const rows = await harness.query(
      `SELECT succeeded FROM login_attempts WHERE kind = 'staff_unlock' AND device_id = $1`,
      [pc.id],
    );
    expect(rows.map((r) => r.succeeded)).toEqual([false, false, false]);
  });
});

describe('P2-08 audit', () => {
  it('rule-10 records who changed the settings and who set the code', async () => {
    const branch = await harness.createBranch();
    const { version } = await settings(branch);
    expect((await patch(branch, { version, offlineTimeoutSeconds: 90 })).status).toBe(200);
    await setCode(branch, CODE);
    const rows = await audit('branch_id', branch);
    // The clock stands still, so the two rows have no order.
    expect(rows.map((r) => r.action).sort()).toEqual([
      'pc_settings.staff_code_set',
      'pc_settings.updated',
    ]);
    for (const row of rows) {
      expect(row).toMatchObject({ actor_type: 'operator', actor_id: manager.id });
      expect(JSON.stringify(row)).not.toContain(CODE);
      expect(JSON.stringify(row)).not.toContain('argon2');
    }
    const updated = rows.find((r) => r.action === 'pc_settings.updated');
    expect(JSON.stringify(updated?.changes)).toContain('90');
  });

  const atTheLock = async (pc: Pc) =>
    (await audit('device_id', pc.id)).filter((row) => String(row.action).startsWith('station.'));

  it('rule-10 records a right and a wrong try at a PC, told apart', async () => {
    const { branch, pc } = await newClub();
    await unlock(pc, WRONG);
    expect(await atTheLock(pc)).toHaveLength(1);
    await unlock(pc);
    const rows = await atTheLock(pc);
    expect(rows).toHaveLength(2);
    // A wrong try must not read as an opened PC.
    expect(rows.filter((row) => row.action === 'station.staff_unlocked')).toHaveLength(1);
    for (const row of rows) {
      expect(row).toMatchObject({ actor_type: 'device', actor_id: pc.id, branch_id: branch });
      expect(row.app).toBe('client');
    }
  });

  // Contract, clientStaffUnlock: "A wrong code answers 403 invalid_staff_code, no code set 409
  // staff_code_not_set. Audited either way."
  it('rule-10 records a try at a PC whose branch has no code set', async () => {
    const { pc } = await newClub(null);
    expect(outcome(await unlock(pc))).toEqual([409, 'staff_code_not_set']);
    expect(await atTheLock(pc)).toHaveLength(1);
  });
});

describe('P2-08 permissions', () => {
  const calls = (branch: string, as: SignedIn) => ({
    get: () => read(branch, as),
    patch: () => patch(branch, { version: 1, guestSignInEnabled: false }, as),
    put: () => putCode(branch, { version: 1, staffCode: CODE }, as),
  });

  const untouched = async (branch: string) =>
    expect(await settings(branch)).toMatchObject({
      guestSignInEnabled: true,
      staffCodeSet: false,
    });

  it('rule-10 refuses an operator without the permission', async () => {
    const branch = await harness.createBranch();
    const viewer = await harness.signedInOperator({
      assignments: [{ permissions: ['hosts.view'] }],
    });
    const none = await harness.signedInOperator({
      assignments: [{ permissions: ['customers.view'] }],
    });
    expect((await calls(branch, viewer).get()).status).toBe(200);
    for (const call of [calls(branch, viewer).patch, calls(branch, viewer).put]) {
      expect(outcome(await call())).toEqual([403, 'forbidden']);
    }
    for (const call of Object.values(calls(branch, none))) {
      expect(outcome(await call())).toEqual([403, 'forbidden']);
    }
    await untouched(branch);
  });

  it('rule-10 answers 404 to an operator of another branch', async () => {
    const branch = await harness.createBranch();
    const other = await harness.createBranch();
    const elsewhere = await harness.signedInOperator({
      assignments: [{ permissions: ['devices.manage', 'hosts.view'], branchId: other }],
    });
    for (const call of Object.values(calls(branch, elsewhere))) {
      expect(outcome(await call())).toEqual([404, 'not_found']);
    }
    await untouched(branch);
    expect((await calls(other, elsewhere).get()).status).toBe(200);
  });

  it('rule-10 refuses no token and a device token', async () => {
    const { pc } = await newClub(null);
    const branch = await harness.createBranch();
    for (const token of [undefined, pc.token]) {
      const options = token === undefined ? {} : { token };
      for (const [method, url, body] of [
        ['GET', path(branch), undefined],
        ['PATCH', path(branch), { version: 1, guestSignInEnabled: false }],
        ['PUT', `${path(branch)}/staff-code`, { version: 1, staffCode: CODE }],
      ] as const) {
        const reply = await harness.request(method, url, { ...options, body });
        expect(reply.status, `${method} ${url}`).toBe(401);
      }
    }
    await untouched(branch);
  });

  it('rule-10 answers 404 for a branch that does not exist', async () => {
    for (const call of Object.values(calls(randomUUID(), manager))) {
      expect(outcome(await call())).toEqual([404, 'not_found']);
    }
  });
});
