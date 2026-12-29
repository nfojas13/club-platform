import { createHash, createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiHarness, type ApiReply, type HarnessOptions, type SignedIn } from './api-harness.js';

/**
 * P2-06 acceptance tests, written from docs/architecture/13-phase-2-tasks.md, ADR 0023 and 0027
 * and the contract: proof of the setup key, adding PCs by MAC address and setup codes.
 */

/** A made-up setup key, obviously fake. */
const FAKE_KEY = 'B'.repeat(43);
const NONCE = 'N'.repeat(22);

let harness: ApiHarness;
let manager: SignedIn;
let macs = 0;

const nextMac = (): string => {
  const n = ++macs;
  return `02:aa:00:${[n >> 16, (n >> 8) & 255, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
};

async function start(options: HarnessOptions = {}) {
  const on = await ApiHarness.start(options);
  await on.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  const as = await on.signedInOperator({
    assignments: [{ permissions: ['devices.manage', 'audit.view'] }],
  });
  return { on, as };
}

beforeAll(async () => {
  // The per-address limit has tests of its own; here it must not get in the way.
  ({ on: harness, as: manager } = await start({ pcConfig: { requestBurst: 100_000 } }));
});

afterAll(async () => {
  await harness?.close();
});

async function makeCode(branch: string, on = harness, as = manager) {
  const reply = await on.request('POST', `/branches/${branch}/setup-codes`, { token: as.token });
  expect(reply.status, reply.text).toBe(201);
  const setupCode = reply.json?.setupCode as string;
  return {
    reply,
    setupCode,
    key: setupCode.split(':').pop() as string,
    keyId: reply.json?.keyId as string,
    codeId: reply.json?.id as string,
  };
}

async function newBranch(on = harness, as = manager) {
  const id = await on.createBranch();
  return { id, ...(await makeCode(id, on, as)) };
}

const hello = (
  setupKey: string,
  macAddress: string,
  extra: Record<string, unknown> = {},
  on = harness,
  headers: Record<string, string> = {},
): Promise<ApiReply> =>
  on.request('POST', '/devices/hello', {
    body: { setupKey, macAddress, clientVersion: '1.0.0', ...extra },
    headers,
  });

const prove = (keyId: string, nonce = NONCE, on = harness, headers: Record<string, string> = {}) =>
  on.request('GET', `/devices/proof?keyId=${keyId}&nonce=${nonce}`, { headers });

const outcome = (reply: ApiReply) => [reply.status, reply.json?.code];
const statuses = (replies: ApiReply[]) =>
  replies.reduce<Record<number, number>>((sum, r) => {
    sum[r.status] = (sum[r.status] ?? 0) + 1;
    return sum;
  }, {});

const hashOf = (key: string): string =>
  createHash('sha256').update(Buffer.from(key, 'base64url')).digest('hex');

/** Everything adding a PC can create. */
const counts = async (on = harness) =>
  (
    await on.query(
      `SELECT (SELECT count(*) FROM devices)::int AS devices,
              (SELECT count(*) FROM stations)::int AS stations,
              (SELECT count(*) FROM hosts)::int AS hosts,
              (SELECT count(*) FROM audit_log WHERE action = 'device.added')::int AS added`,
    )
  )[0];

const inBranch = async (branch: string, on = harness) =>
  (
    await on.query(
      `SELECT (SELECT count(*) FROM devices WHERE branch_id = $1)::int AS devices,
              (SELECT count(*) FROM stations WHERE branch_id = $1)::int AS stations,
              (SELECT count(*) FROM hosts WHERE branch_id = $1)::int AS hosts,
              (SELECT count(*) FROM audit_log
                WHERE branch_id = $1 AND action = 'device.added')::int AS added`,
      [branch],
    )
  )[0];

const all = (n: number) => ({ devices: n, stations: n, hosts: n, added: n });

describe('the server proves that it knows the setup key', () => {
  it('rule-10 answers HMAC-SHA-256 keyed with SHA-256(key) over context, nonce and key id', async () => {
    const branch = await newBranch();
    const hash = Buffer.from(hashOf(branch.key), 'hex');
    const keyId = createHash('sha256').update(hash).digest('hex').slice(0, 16);
    for (const nonce of ['q'.repeat(22), 'Z'.repeat(43)]) {
      const reply = await prove(keyId, nonce);
      expect(reply.json).toEqual({
        proof: createHmac('sha256', hash)
          .update(`club-server-proof-v1\n${nonce}\n${keyId}`)
          .digest('base64url'),
      });
      expect(reply.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('rule-10 gives no proof for an unknown key, a revoked code or an archived branch', async () => {
    const revoked = await newBranch();
    const reply = await harness.request(
      'POST',
      `/branches/${revoked.id}/setup-codes/${revoked.codeId}/revoke`,
      { token: manager.token },
    );
    expect(reply.status, reply.text).toBe(200);
    const archived = await newBranch();
    await harness.query(`UPDATE branches SET status = 'archived' WHERE id = $1`, [archived.id]);
    for (const keyId of ['0'.repeat(16), revoked.keyId, archived.keyId]) {
      expect(outcome(await prove(keyId))).toEqual([401, 'setup_key_invalid']);
    }
  });

  it('refuses a nonce or key id outside the written form', async () => {
    const { keyId } = await newBranch();
    for (const [id, nonce] of [
      [keyId, 'a'.repeat(21)],
      [keyId, 'a'.repeat(44)],
      [keyId.toUpperCase().replace(/\d/g, 'A'), NONCE],
      [keyId.slice(1), NONCE],
    ] as const) {
      expect((await prove(id, nonce)).status).toBe(400);
    }
  });
});

describe('who may say hello', () => {
  it('rule-10 a PC cannot choose its branch, seat, number or identity', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const before = await counts();
    for (const extra of [
      { branchId: b.id },
      { deviceId: randomUUID() },
      { stationNumber: 5 },
      { stationName: 'Mine' },
      { status: 'active' },
    ]) {
      expect((await hello(a.key, nextMac(), extra)).status, JSON.stringify(extra)).toBe(400);
    }
    expect(await counts()).toEqual(before);
  });

  it.each([
    '00:00:00:00:00:00',
    'ff:ff:ff:ff:ff:ff',
    '33:33:00:00:00:01',
    '03:00:00:00:00:01',
    '02-AA-00-00-00-01',
    '02aa00000001',
    '02:AA:00:00:00:01',
    '02:aa:00:00:00:01 ',
    '02:aa:00:00:00',
  ])('rule-10 refuses the address "%s" with a live key and creates nothing', async (mac) => {
    const branch = await newBranch();
    const before = await counts();
    expect((await hello(branch.key, mac)).status).toBe(400);
    expect(await counts()).toEqual(before);
  });

  it('rule-10 does not tell an unknown key anything about an address or a client version', async () => {
    const branch = await newBranch();
    const mac = nextMac();
    await hello(branch.key, mac);
    for (const address of [mac, nextMac()]) {
      const reply = await hello(FAKE_KEY, address, { clientVersion: '0.0.0' });
      expect(outcome(reply)).toEqual([401, 'setup_key_invalid']);
    }
  });

  it('refuses a body that is not in the written form, and creates nothing', async () => {
    const branch = await newBranch();
    const before = await counts();
    for (const extra of [
      { computerName: 'has space' },
      { computerName: '' },
      { computerName: 'a'.repeat(64) },
      { computerName: null },
      { clientVersion: '1.0' },
      { clientVersion: undefined },
      { macAddress: undefined },
      { setupKey: undefined },
      { setupKey: `${branch.key}=` },
    ]) {
      const reply = await hello(branch.key, nextMac(), extra);
      expect(reply.status, JSON.stringify(Object.keys(extra))).toBe(400);
    }
    expect(await counts()).toEqual(before);
  });
});

describe('adding a PC', () => {
  it('returns exactly the identity of the contract and records what the PC reported', async () => {
    const branch = await newBranch();
    const mac = nextMac();
    const reply = await hello(branch.key, mac, { computerName: 'DESK-5', clientVersion: '2.3.0' });
    expect(Object.keys(reply.json ?? {}).sort()).toEqual([
      'branchId',
      'deviceId',
      'stationId',
      'stationName',
      'stationNumber',
    ]);
    expect(reply.headers.get('cache-control')).toBe('no-store');
    const [device] = await harness.query(
      `SELECT status, branch_id, computer_name, client_version, host(ip_address) AS ip
       FROM devices WHERE id = $1`,
      [reply.json?.deviceId],
    );
    expect(device).toEqual({
      status: 'active',
      branch_id: branch.id,
      computer_name: 'DESK-5',
      client_version: '2.3.0',
      ip: '127.0.0.1',
    });
    const [station] = await harness.query('SELECT host_group_id FROM stations WHERE id = $1', [
      reply.json?.stationId,
    ]);
    expect(station).toEqual({ host_group_id: null });
  });

  it('rule-11 a known PC keeps its seat at every later boot, without a new audit entry', async () => {
    const branch = await newBranch();
    const mac = nextMac();
    const first = await hello(branch.key, mac, { computerName: 'BOOT-4' });
    const [before] = await harness.query('SELECT version FROM devices WHERE id = $1', [
      first.json?.deviceId,
    ]);
    // A later boot with another computer name, a newer client and the second code of the branch.
    const second = await makeCode(branch.id);
    const again = await hello(second.key, mac, {
      computerName: 'RENAMED-9',
      clientVersion: '1.1.0',
    });
    expect(again.json).toEqual(first.json);
    expect(await inBranch(branch.id)).toEqual(all(1));
    const [after] = await harness.query(
      'SELECT version, client_version FROM devices WHERE id = $1',
      [first.json?.deviceId],
    );
    expect(after).toEqual({ version: before?.version, client_version: '1.1.0' });
  });

  it.each([
    ['PC-0', 1, 'PC-0'],
    ['PC-10000', 1, 'PC-10000'],
    ['PC-9999', 9999, 'PC-9999'],
    ['ROOM2-007', 7, 'ROOM2-007'],
    ['12', 12, '12'],
    ['SEAT-12-B', 1, 'SEAT-12-B'],
    [`${'x'.repeat(61)}42`, 42, `${'x'.repeat(61)}42`],
  ])('numbers and names a first PC called %s', async (computerName, number, name) => {
    const branch = await newBranch();
    const reply = await hello(branch.key, nextMac(), { computerName });
    expect(reply.json).toMatchObject({ stationNumber: number, stationName: name });
  });

  it('keeps the number of a blocked PC and frees the number of a retired seat', async () => {
    const branch = await newBranch();
    const blocked = await hello(branch.key, nextMac(), { computerName: 'PC-1' });
    await harness.query(`UPDATE devices SET status = 'blocked' WHERE id = $1`, [
      blocked.json?.deviceId,
    ]);
    const second = await hello(branch.key, nextMac(), { computerName: 'PC-1' });
    expect(second.json?.stationNumber).toBe(2);
    await harness.query('DELETE FROM hosts WHERE station_id = $1', [second.json?.stationId]);
    await harness.query('UPDATE stations SET retired = true, host_group_id = NULL WHERE id = $1', [
      second.json?.stationId,
    ]);
    const third = await hello(branch.key, nextMac(), { computerName: 'PC-2' });
    expect(third.json?.stationNumber).toBe(2);
  });

  it('numbers each branch on its own', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    for (const branch of [a, b]) {
      const reply = await hello(branch.key, nextMac());
      expect(reply.json).toMatchObject({
        branchId: branch.id,
        stationNumber: 1,
        stationName: 'PC-01',
      });
    }
  });

  it.each(['devices', 'stations', 'hosts', 'audit_log'])(
    'rule-11 adds nothing at all when writing %s fails, and adds the PC at the next try',
    async (table) => {
      const branch = await newBranch();
      const mac = nextMac();
      await harness.query(`CREATE FUNCTION test_fail() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$`);
      await harness.query(`CREATE TRIGGER test_fail BEFORE INSERT ON ${table}
        FOR EACH ROW EXECUTE FUNCTION test_fail()`);
      try {
        const reply = await hello(branch.key, mac);
        expect(reply.status).toBe(500);
        expect(reply.text).not.toContain('injected');
      } finally {
        await harness.query(`DROP TRIGGER test_fail ON ${table}`);
        await harness.query('DROP FUNCTION test_fail()');
      }
      expect(await inBranch(branch.id)).toEqual(all(0));
      expect((await hello(branch.key, mac)).json).toMatchObject({ stationNumber: 1 });
      expect(await inBranch(branch.id)).toEqual(all(1));
    },
  );
});

describe('rule-11 repeated and simultaneous hellos', () => {
  it('50 at once for one new address, with different names, make one PC and one audit entry', async () => {
    const branch = await newBranch();
    const mac = nextMac();
    const replies = await Promise.all(
      Array.from({ length: 50 }, (_, i) => hello(branch.key, mac, { computerName: `N-${i + 1}` })),
    );
    expect(statuses(replies)).toEqual({ 200: 50 });
    expect(new Set(replies.map((r) => r.text)).size).toBe(1);
    expect(await inBranch(branch.id)).toEqual(all(1));
  });

  it('adds a PC that was allowed again once, also when its hellos arrive together', async () => {
    const branch = await newBranch();
    const mac = nextMac();
    const first = await hello(branch.key, mac);
    await harness.query('DELETE FROM hosts WHERE device_id = $1', [first.json?.deviceId]);
    const replies = await Promise.all(Array.from({ length: 30 }, () => hello(branch.key, mac)));
    expect(statuses(replies)).toEqual({ 200: 30 });
    expect(new Set(replies.map((r) => r.text)).size).toBe(1);
    expect(replies[0]?.json?.deviceId).toBe(first.json?.deviceId);
    expect(
      await harness.query('SELECT 1 FROM hosts WHERE device_id = $1', [first.json?.deviceId]),
    ).toHaveLength(1);
    expect(
      await harness.query(
        `SELECT 1 FROM audit_log WHERE action = 'device.added' AND entity_id = $1`,
        [first.json?.deviceId],
      ),
    ).toHaveLength(2);
  });

  it('seats an allowed-again PC in one branch only when two branches ask at once', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    for (let round = 0; round < 10; round++) {
      const mac = nextMac();
      const first = await hello(a.key, mac);
      await harness.query('DELETE FROM hosts WHERE device_id = $1', [first.json?.deviceId]);
      const replies = await Promise.all([hello(a.key, mac), hello(b.key, mac)]);
      expect(replies.map((r) => r.status).sort()).toEqual([200, 403]);
      expect(replies.find((r) => r.status === 403)?.json?.code).toBe('device_other_branch');
      const winner = replies.find((r) => r.status === 200);
      expect(
        await harness.query(
          `SELECT h.branch_id AS seat, d.branch_id AS device FROM hosts h
           JOIN devices d ON d.id = h.device_id WHERE d.id = $1`,
          [first.json?.deviceId],
        ),
      ).toEqual([{ seat: winner?.json?.branchId, device: winner?.json?.branchId }]);
    }
  });

  it.each(['blocked', 'removed'])(
    'rule-10 refuses 20 simultaneous hellos of a %s PC and changes nothing',
    async (status) => {
      const branch = await newBranch();
      const mac = nextMac();
      const added = await hello(branch.key, mac);
      await harness.query('UPDATE devices SET status = $2 WHERE id = $1', [
        added.json?.deviceId,
        status,
      ]);
      if (status === 'removed') {
        await harness.query('DELETE FROM hosts WHERE device_id = $1', [added.json?.deviceId]);
      }
      const row = () =>
        harness.query('SELECT * FROM devices WHERE id = $1', [added.json?.deviceId]);
      const [before, total] = [await row(), await counts()];
      const replies = await Promise.all(
        Array.from({ length: 20 }, () => hello(branch.key, mac, { computerName: 'BACK' })),
      );
      expect(replies.map(outcome)).toEqual(Array(20).fill([403, `device_${status}`]));
      expect(await row()).toEqual(before);
      expect(await counts()).toEqual(total);
    },
  );

  it('rule-11 adds no PC with a code once its revocation was answered', async () => {
    const branch = await newBranch();
    const storm = Array.from({ length: 40 }, () => hello(branch.key, nextMac()));
    let atAnswer: unknown;
    const revoke = harness
      .request('POST', `/branches/${branch.id}/setup-codes/${branch.codeId}/revoke`, {
        token: manager.token,
      })
      .then(async (reply) => {
        atAnswer = await inBranch(branch.id);
        return reply;
      });
    const [revoked, ...replies] = await Promise.all([revoke, ...storm]);
    expect(revoked?.status, revoked?.text).toBe(200);
    const added = replies.filter((r) => r.status === 200).length;
    expect(replies.filter((r) => r.status !== 200).map(outcome)).toEqual(
      Array(40 - added).fill([401, 'setup_key_invalid']),
    );
    expect(await inBranch(branch.id)).toEqual(all(added));
    // Nothing was added after the revocation was answered.
    expect(atAnswer).toEqual(all(added));
    expect(outcome(await hello(branch.key, nextMac()))).toEqual([401, 'setup_key_invalid']);
  });
});

describe('a whole club boots at once', () => {
  it('rule-10 200 new PCs behind one address, with the default settings, are all added', async () => {
    const { on, as } = await start();
    try {
      const branch = await newBranch(on, as);
      const pcs = Array.from({ length: 200 }, () => nextMac());
      // As the client does: the proof first, then hello. Every PC has the computer name of the image.
      const boot = pcs.map(async (mac) => {
        const proof = await prove(branch.keyId, NONCE, on);
        const added = await hello(branch.key, mac, { computerName: 'DISKLESS-1' }, on);
        return [proof, added] as const;
      });
      // Staff are not shut out meanwhile.
      const staff = on.request('GET', `/branches/${branch.id}/setup-codes`, { token: as.token });
      const replies = await Promise.all(boot);
      expect((await staff).status).toBe(200);
      expect(statuses(replies.map(([p]) => p))).toEqual({ 200: 200 });
      expect(statuses(replies.map(([, h]) => h))).toEqual({ 200: 200 });
      const numbers = replies.map(([, h]) => h.json?.stationNumber as number);
      expect([...numbers].sort((x, y) => x - y)).toEqual(
        Array.from({ length: 200 }, (_, i) => i + 1),
      );
      expect(await inBranch(branch.id, on)).toEqual(all(200));
    } finally {
      await on.close();
    }
  }, 120_000);

  it('rule-10 adds exactly 250 new PCs per branch in 10 minutes, however they arrive', async () => {
    const branch = await newBranch();
    const other = await newBranch();
    const second = await makeCode(branch.id);
    const pcs = Array.from({ length: 260 }, () => nextMac());
    // Both codes of the branch: the limit is the branch's, not the code's.
    const wave = (from: number, to: number) =>
      Promise.all(
        pcs.slice(from, to).map((mac, i) => hello(i % 2 === 0 ? branch.key : second.key, mac)),
      );
    // Two waves, because Windows refuses more than about 200 connections waiting at once. The
    // second one crosses the limit with all its hellos at once.
    const replies = [...(await wave(0, 190)), ...(await wave(190, 260))];
    expect(statuses(replies)).toEqual({ 200: 250, 429: 10 });
    for (const refused of replies.filter((r) => r.status === 429)) {
      expect(refused.json?.code).toBe('rate_limited');
      const wait = Number(refused.headers.get('retry-after'));
      expect(wait).toBeGreaterThan(0);
      expect(wait).toBeLessThanOrEqual(600);
    }
    expect(await inBranch(branch.id)).toEqual(all(250));
    // Another branch is not affected, and a known PC still gets its identity.
    expect((await hello(other.key, nextMac())).status).toBe(200);
    const known = pcs[replies.findIndex((r) => r.status === 200)] as string;
    expect((await hello(branch.key, known)).status).toBe(200);
  }, 120_000);

  it('rule-11 the last place of the limit serves every simultaneous hello of one PC', async () => {
    const { on, as } = await start({ pcConfig: { maxNewPerBranch: 2 } });
    try {
      const branch = await newBranch(on, as);
      expect((await hello(branch.key, nextMac(), {}, on)).status).toBe(200);
      const mac = nextMac();
      const replies = await Promise.all(
        Array.from({ length: 20 }, () => hello(branch.key, mac, {}, on)),
      );
      expect(statuses(replies)).toEqual({ 200: 20 });
      expect(await inBranch(branch.id, on)).toEqual(all(2));
    } finally {
      await on.close();
    }
  });
});

describe('rate limits of the public routes', () => {
  it('rule-10 guessing is limited per source address, which a PC cannot name itself', async () => {
    const { on } = await start({ pcConfig: { requestBurst: 3, requestsPerSecond: 1 } });
    try {
      const forged = (i: number) => ({ 'x-forwarded-for': `10.0.0.${i}` });
      const hellos: ApiReply[] = [];
      for (let i = 0; i < 6; i++) {
        hellos.push(await hello(FAKE_KEY, nextMac(), {}, on, forged(i)));
      }
      expect(statuses(hellos.slice(0, 3))).toEqual({ 401: 3 });
      expect(hellos.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(2);
      const proofs: ApiReply[] = [];
      for (let i = 0; i < 6; i++) {
        proofs.push(await prove('0'.repeat(16), NONCE, on, forged(i)));
      }
      expect(proofs.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(2);
      const refused = proofs.find((r) => r.status === 429) as ApiReply;
      expect(refused.json?.code).toBe('rate_limited');
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    } finally {
      await on.close();
    }
  });

  it('requests that are not in the written form count too', async () => {
    const { on } = await start({ pcConfig: { requestBurst: 3, requestsPerSecond: 1 } });
    try {
      const replies: ApiReply[] = [];
      for (let i = 0; i < 6; i++) replies.push(await hello('short', 'not-a-mac', {}, on));
      expect(replies.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(2);
    } finally {
      await on.close();
    }
  });

  it('rule-10 refuses a client that is too old, known or new, comparing number by number', async () => {
    const { on, as } = await start({ pcConfig: { minClientVersion: '1.9.0' } });
    try {
      const branch = await newBranch(on, as);
      const mac = nextMac();
      expect((await hello(branch.key, mac, { clientVersion: '1.10.0' }, on)).status).toBe(200);
      expect((await hello(branch.key, nextMac(), { clientVersion: '1.9.0.0' }, on)).status).toBe(
        200,
      );
      for (const address of [mac, nextMac()]) {
        const reply = await hello(branch.key, address, { clientVersion: '1.8.99' }, on);
        expect(outcome(reply)).toEqual([403, 'client_too_old']);
      }
      expect(await inBranch(branch.id, on)).toEqual(all(2));
    } finally {
      await on.close();
    }
  });
});

describe('setup codes: permissions and branches', () => {
  const calls = (branch: string, code: string) =>
    [
      ['GET', `/branches/${branch}/setup-codes`],
      ['POST', `/branches/${branch}/setup-codes`],
      ['POST', `/branches/${branch}/setup-codes/${code}/revoke`],
    ] as const;

  const stored = () =>
    harness.query(
      `SELECT (SELECT count(*) FROM setup_keys)::int AS keys,
              (SELECT count(*) FROM setup_keys WHERE revoked_at IS NOT NULL)::int AS revoked,
              (SELECT count(*) FROM audit_log WHERE action LIKE 'setup_code.%')::int AS audit`,
    );

  const refused = async (
    branch: { id: string; codeId: string },
    token: string | undefined,
    status: number,
  ) => {
    const before = await stored();
    for (const [method, path] of calls(branch.id, branch.codeId)) {
      const reply = await harness.request(method, path, token === undefined ? {} : { token });
      expect(reply.status, `${method} ${path}`).toBe(status);
      expect(reply.text).not.toContain('CLUB1');
      expect(reply.text).not.toContain(branch.codeId);
    }
    expect(await stored()).toEqual(before);
  };

  it('rule-10 refuses a call without a token, or with a token that is not an operator', async () => {
    const branch = await newBranch();
    await refused(branch, undefined, 401);
    await refused(branch, `${'e'.repeat(20)}.${'e'.repeat(40)}.${'e'.repeat(43)}`, 401);
  });

  it('rule-10 refuses an operator with every other permission, but not devices.manage', async () => {
    const branch = await newBranch();
    const operator = await harness.signedInOperator({
      assignments: [
        {
          permissions: [
            'hosts.view',
            'hosts.manage',
            'hosts.control',
            'sessions.manage',
            'customers.view',
            'customers.manage',
            'audit.view',
          ],
        },
      ],
    });
    await refused(branch, operator.token, 403);
  });

  it('rule-10 answers 404 to devices.manage of another branch', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const operator = await harness.signedInOperator({
      assignments: [{ permissions: ['devices.manage'], branchId: b.id }],
    });
    await refused(a, operator.token, 404);
  });

  it('rule-10 refuses an operator who still has to change the password', async () => {
    const branch = await newBranch();
    const operator = await harness.signedInOperator({
      assignments: [{ permissions: ['devices.manage'] }],
      mustChangePassword: true,
    });
    await refused(branch, operator.token, 403);
  });

  it('answers 404 for a branch or a code that does not exist, and refuses an archived branch', async () => {
    const branch = await newBranch();
    for (const [method, path] of [
      ...calls(randomUUID(), branch.codeId),
      ['POST', `/branches/${branch.id}/setup-codes/${randomUUID()}/revoke`] as const,
    ]) {
      expect((await harness.request(method, path, { token: manager.token })).status, path).toBe(
        404,
      );
    }
    const archived = await harness.createBranch('archived');
    const reply = await harness.request('POST', `/branches/${archived}/setup-codes`, {
      token: manager.token,
    });
    expect(reply.status).toBe(409);
  });

  it('rule-11 revoking needs an Idempotency-Key, which cannot be reused for another code', async () => {
    const branch = await newBranch();
    const other = await makeCode(branch.id);
    const revoke = (code: string, key: string) =>
      harness.request('POST', `/branches/${branch.id}/setup-codes/${code}/revoke`, {
        token: manager.token,
        headers: { 'idempotency-key': key },
      });
    expect((await revoke(branch.codeId, '')).status).toBe(400);
    const key = randomUUID();
    const replies = await Promise.all(Array.from({ length: 5 }, () => revoke(branch.codeId, key)));
    expect(replies.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(1);
    expect(replies.every((r) => r.status === 200 || r.status === 409)).toBe(true);
    // The other code is still live whatever the answer to the reused key was.
    await revoke(other.codeId, key);
    expect((await revoke(branch.codeId, key)).status).toBe(200);
    expect(
      await harness.query(
        `SELECT entity_id, count(*)::int AS n FROM audit_log
         WHERE action = 'setup_code.revoked' AND branch_id = $1 AND entity_id = $2
         GROUP BY entity_id`,
        [branch.id, branch.codeId],
      ),
    ).toEqual([{ entity_id: branch.codeId, n: 1 }]);
  });

  it('lists revoked codes too, a page at a time, without any key or hash', async () => {
    const branch = await newBranch();
    await harness.request('POST', `/branches/${branch.id}/setup-codes/${branch.codeId}/revoke`, {
      token: manager.token,
    });
    const second = await makeCode(branch.id);
    const third = await makeCode(branch.id);
    const page = (query: string) =>
      harness.request('GET', `/branches/${branch.id}/setup-codes${query}`, {
        token: manager.token,
      });
    const first = await page('?limit=2');
    const cursor = (first.json?.page as { nextCursor: string }).nextCursor;
    const rest = await page(`?limit=2&cursor=${encodeURIComponent(cursor)}`);
    const items = [first, rest].flatMap((r) => r.json?.items as Record<string, unknown>[]);
    expect(items.map((i) => i.id).sort()).toEqual(
      [branch.codeId, second.codeId, third.codeId].sort(),
    );
    expect(items.filter((i) => i.revokedAt !== undefined).map((i) => i.id)).toEqual([
      branch.codeId,
    ]);
    for (const item of items) {
      expect(
        Object.keys(item)
          .filter((k) => k !== 'revokedAt')
          .sort(),
      ).toEqual(['branchId', 'createdAt', 'id', 'keyId']);
    }
    for (const secret of [branch.key, second.key, third.key]) {
      expect(first.text + rest.text).not.toContain(secret);
      expect(first.text + rest.text).not.toContain(hashOf(secret));
    }
  });

  it('rule-10 makes no code while the server name is not configured', async () => {
    const { on, as } = await start({ pcConfig: { serverName: undefined } });
    try {
      const branch = await on.createBranch();
      const reply = await on.request('POST', `/branches/${branch}/setup-codes`, {
        token: as.token,
      });
      expect(reply.status).toBeGreaterThanOrEqual(400);
      expect(await on.query('SELECT 1 FROM setup_keys')).toEqual([]);
    } finally {
      await on.close();
    }
  });
});

describe('audit of codes and added PCs', () => {
  it('rule-10 records who made and revoked a code, with no key or hash', async () => {
    const branch = await newBranch();
    // The harness clock stands still; without this both entries have one time and no order.
    harness.clock.advance(1000);
    await harness.request('POST', `/branches/${branch.id}/setup-codes/${branch.codeId}/revoke`, {
      token: manager.token,
    });
    const log = await harness.request('GET', `/audit-log?entityId=${branch.codeId}`, {
      token: manager.token,
    });
    const items = log.json?.items as Record<string, unknown>[];
    expect(items.map((i) => i.action)).toEqual(['setup_code.revoked', 'setup_code.created']);
    for (const item of items) {
      expect(item).toMatchObject({
        actorType: 'operator',
        actorId: manager.id,
        branchId: branch.id,
      });
      expect(item.deviceId).toBeUndefined();
    }
    expect(log.text).not.toContain(branch.key);
    expect(log.text).not.toContain(hashOf(branch.key));
  });

  it('rule-10 returns the deviceId of an added PC, only to auditors of its branch', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const added = await hello(a.key, nextMac());
    const auditor = async (branchId: string) =>
      harness.signedInOperator({ assignments: [{ permissions: ['audit.view'], branchId }] });
    const query = `/audit-log?entityId=${String(added.json?.deviceId)}`;
    const own = await harness.request('GET', query, { token: (await auditor(a.id)).token });
    expect(own.json?.items).toEqual([
      expect.objectContaining({ action: 'device.added', deviceId: added.json?.deviceId }),
    ]);
    const other = await harness.request('GET', query, { token: (await auditor(b.id)).token });
    expect(other.json?.items).toEqual([]);
  });
});

describe('rule-10 secrets of adding PCs never reach a log or an error answer', () => {
  /** What would give the key away: the key itself, the code, or the stored hash (the proof key). */
  const secretsOf = (code: { key: string; setupCode: string }) => [
    code.key,
    code.setupCode,
    hashOf(code.key),
  ];

  const clean = (text: string, secrets: string[]) => {
    for (const secret of secrets) expect(text).not.toContain(secret);
  };

  it('in use: made, proved, added, refused and listed', async () => {
    const branch = await newBranch();
    const mac = nextMac();
    await prove(branch.keyId);
    await hello(branch.key, mac);
    await hello(branch.key, mac);
    await harness.request('GET', `/branches/${branch.id}/setup-codes`, { token: manager.token });
    clean(harness.capture.text, secretsOf(branch));
  });

  it('when a request is wrong: misplaced key, broken JSON, key in the address', async () => {
    const branch = await newBranch();
    const replies = [
      await hello(branch.key, 'not-a-mac'),
      await hello(branch.key, nextMac(), { extra: branch.setupCode }),
      await hello(branch.setupCode, nextMac()),
      await harness.request('GET', `/devices/proof?setupKey=${branch.key}`),
      await harness.request('GET', `/devices/proof?setupCode=${branch.setupCode}`),
    ];
    // A field named after the key is named back to its sender; it must still not be logged.
    await harness.request('POST', '/devices/hello', { body: { [branch.key]: branch.key } });
    for (const broken of [`{"setupKey":"${branch.key}",}`, branch.setupCode, `"${branch.key}`]) {
      const res = await fetch(`${harness.base}/devices/hello`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: broken,
      });
      replies.push({
        status: res.status,
        text: await res.text(),
        json: undefined,
        headers: res.headers,
      });
    }
    for (const reply of replies) {
      expect(reply.status).toBeGreaterThanOrEqual(400);
      expect(reply.status).toBeLessThan(500);
      clean(reply.text, secretsOf(branch));
    }
    clean(harness.capture.text, secretsOf(branch));
  });

  it('when the database fails while a key is looked up', async () => {
    const branch = await newBranch();
    const role = `"${harness.sandbox.appRole}"`;
    const from = harness.capture.raw.length;
    await harness.query(`REVOKE SELECT ON setup_keys FROM ${role}`);
    try {
      for (const reply of [await hello(branch.key, nextMac()), await prove(branch.keyId)]) {
        expect(reply.status).toBe(500);
        clean(reply.text, secretsOf(branch));
      }
    } finally {
      await harness.query(`GRANT SELECT ON setup_keys TO ${role}`);
    }
    const logged = harness.capture.raw.slice(from).join('\n');
    expect(logged).not.toBe('');
    clean(logged, secretsOf(branch));
  });

  it('when the database fails while a new code is stored', async () => {
    const branch = await harness.createBranch();
    const from = harness.capture.raw.length;
    await harness.query(`CREATE FUNCTION test_fail() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$`);
    await harness.query(`CREATE TRIGGER test_fail BEFORE INSERT ON setup_keys
      FOR EACH ROW EXECUTE FUNCTION test_fail()`);
    try {
      const reply = await harness.request('POST', `/branches/${branch}/setup-codes`, {
        token: manager.token,
      });
      expect(reply.status).toBe(500);
      expect(reply.text).not.toContain('CLUB1');
    } finally {
      await harness.query('DROP TRIGGER test_fail ON setup_keys');
      await harness.query('DROP FUNCTION test_fail()');
    }
    const logged = harness.capture.raw.slice(from).join('\n');
    expect(logged).not.toBe('');
    // No key hash (64 hex digits) and no setup code.
    expect(logged).not.toMatch(/\b[0-9a-f]{64}\b/);
    expect(logged).not.toContain('CLUB1');
  });
});
