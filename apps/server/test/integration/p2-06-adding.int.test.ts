import { createHash, createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiHarness, type ApiReply, type HarnessOptions, type SignedIn } from './api-harness.js';

/** P2-06: proof of the setup key, adding PCs by MAC address and setup codes (ADR 0023, 0027). */

/** A made-up setup key, obviously fake. */
const FAKE_KEY = 'A'.repeat(43);
const NONCE = 'A'.repeat(22);

let harness: ApiHarness;
let manager: SignedIn;
let macs = 0;

const nextMac = (): string => {
  const n = ++macs;
  return `02:00:00:00:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
};

beforeAll(async () => {
  harness = await ApiHarness.start();
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  manager = await harness.signedInOperator({
    assignments: [{ permissions: ['devices.manage', 'audit.view'] }],
  });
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
    id: reply.json?.id as string,
  };
}

async function newBranch() {
  const id = await harness.createBranch();
  const { id: codeId, ...code } = await makeCode(id);
  return { ...code, id, codeId };
}

const hello = (
  setupKey: string,
  macAddress: string,
  extra: Record<string, unknown> = {},
  on = harness,
): Promise<ApiReply> =>
  on.request('POST', '/devices/hello', {
    body: { setupKey, macAddress, clientVersion: '1.0.0', ...extra },
  });

const outcome = (reply: ApiReply) => [reply.status, reply.json?.code];

const rows = async (branch: string, on = harness) =>
  on.query(
    `SELECT s.number, s.name, s.host_group_id, d.mac_address::text AS mac, d.id AS device
     FROM stations s JOIN hosts h ON h.station_id = s.id JOIN devices d ON d.id = h.device_id
     WHERE s.branch_id = $1 ORDER BY s.number`,
    [branch],
  );

const counts = async () =>
  (
    await harness.query(
      `SELECT (SELECT count(*) FROM devices)::int AS devices,
              (SELECT count(*) FROM stations)::int AS stations,
              (SELECT count(*) FROM audit_log WHERE action = 'device.added')::int AS added`,
    )
  )[0];

describe('proof of the setup key', () => {
  it('rule-10 proves the key in the written form of ADR 0027, only while it is live', async () => {
    const branch = await newBranch();
    const hash = createHash('sha256').update(Buffer.from(branch.key, 'base64url')).digest();
    const keyId = createHash('sha256').update(hash).digest('hex').slice(0, 16);
    expect(branch.keyId).toBe(keyId);
    const ask = () => harness.request('GET', `/devices/proof?keyId=${keyId}&nonce=${NONCE}`);
    const reply = await ask();
    expect(reply.json).toEqual({
      proof: createHmac('sha256', hash)
        .update(`club-server-proof-v1\n${NONCE}\n${keyId}`)
        .digest('base64url'),
    });
    expect(reply.headers.get('cache-control')).toBe('no-store');

    await harness.query('UPDATE setup_keys SET revoked_at = now() WHERE key_id = $1', [keyId]);
    expect(outcome(await ask())).toEqual([401, 'setup_key_invalid']);
  });

  it('refuses a question that is not in the written form', async () => {
    for (const query of ['', `?keyId=x&nonce=${NONCE}`, `?keyId=${'0'.repeat(16)}&nonce=short`]) {
      expect((await harness.request('GET', `/devices/proof${query}`)).status).toBe(400);
    }
  });
});

describe('hello', () => {
  it('rule-10 is refused without a live setup key, and nothing is created', async () => {
    const revoked = await newBranch();
    await harness.query('UPDATE setup_keys SET revoked_at = now() WHERE id = $1', [revoked.codeId]);
    const archived = await newBranch();
    await harness.query(`UPDATE branches SET status = 'archived' WHERE id = $1`, [archived.id]);
    const before = await counts();
    for (const key of [FAKE_KEY, revoked.key, archived.key]) {
      expect(outcome(await hello(key, nextMac()))).toEqual([401, 'setup_key_invalid']);
    }
    expect(await counts()).toEqual(before);
  });

  it('adds a new PC once: seat in the default group, identity, audit', async () => {
    const branch = await newBranch();
    const group = randomUUID();
    await harness.query(`INSERT INTO host_groups (id, branch_id, name) VALUES ($1, $2, 'VIP')`, [
      group,
      branch.id,
    ]);
    await harness.query(
      'INSERT INTO branch_pc_settings (branch_id, default_host_group_id) VALUES ($1, $2)',
      [branch.id, group],
    );
    const mac = nextMac();
    const first = await hello(branch.key, mac, { computerName: 'GAMER-07' });
    expect(first.status, first.text).toBe(200);
    expect(first.json).toMatchObject({
      branchId: branch.id,
      stationNumber: 7,
      stationName: 'GAMER-07',
    });
    const again = await hello(branch.key, mac, { computerName: 'GAMER-07' });
    expect(again.json).toEqual(first.json);
    expect(await rows(branch.id)).toEqual([
      { number: 7, name: 'GAMER-07', host_group_id: group, mac, device: first.json?.deviceId },
    ]);

    const log = await harness.request(
      'GET',
      `/audit-log?entityId=${String(first.json?.deviceId)}`,
      {
        token: manager.token,
      },
    );
    expect(log.json?.items).toEqual([
      expect.objectContaining({
        action: 'device.added',
        actorType: 'device',
        actorId: first.json?.deviceId,
        deviceId: first.json?.deviceId,
        branchId: branch.id,
        app: 'client',
      }),
    ]);
  });

  it('rule-11 simultaneous hellos of one PC add it once', async () => {
    const branch = await newBranch();
    const mac = nextMac();
    const replies = await Promise.all(Array.from({ length: 20 }, () => hello(branch.key, mac)));
    expect(replies.map((r) => r.status)).toEqual(Array(20).fill(200));
    expect(new Set(replies.map((r) => r.text)).size).toBe(1);
    expect(await rows(branch.id)).toHaveLength(1);
  });

  it('rule-11 one address sent with keys of two branches at once is added to one only', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    for (let round = 0; round < 5; round++) {
      const mac = nextMac();
      const replies = await Promise.all([hello(a.key, mac), hello(b.key, mac)]);
      expect(replies.map((r) => r.status).sort()).toEqual([200, 403]);
      expect(replies.find((r) => r.status === 403)?.json?.code).toBe('device_other_branch');
      expect(
        await harness.query(
          'SELECT 1 FROM hosts h JOIN devices d ON d.id = h.device_id WHERE d.mac_address = $1',
          [mac],
        ),
      ).toHaveLength(1);
    }
  });

  it('takes the number of the computer name if free, else the next free one', async () => {
    const branch = await newBranch();
    const add = async (computerName?: string) => {
      const reply = await hello(
        branch.key,
        nextMac(),
        computerName === undefined ? {} : { computerName },
      );
      return [reply.json?.stationNumber, reply.json?.stationName];
    };
    expect(await add('PC-3')).toEqual([3, 'PC-3']);
    expect(await add('OTHER-03')).toEqual([1, 'OTHER-03']);
    expect(await add()).toEqual([2, 'PC-02']);
    expect(await add()).toEqual([4, 'PC-04']);
  });

  it('200 PCs booting at once are all added, with 200 different numbers', async () => {
    const branch = await newBranch();
    const pcs = Array.from({ length: 200 }, (_, i) => ({
      mac: nextMac(),
      // Half share one computer name, as a diskless image can; half send none.
      extra: i % 2 === 0 ? { computerName: 'IMAGE-001' } : {},
    }));
    const replies = await Promise.all(pcs.map((pc) => hello(branch.key, pc.mac, pc.extra)));
    expect(replies.filter((r) => r.status !== 200).map((r) => r.text)).toEqual([]);
    expect(new Set(replies.map((r) => r.json?.stationNumber)).size).toBe(200);
    expect(await rows(branch.id)).toHaveLength(200);
    // The proof questions of the same boot are not refused either.
    const proofs = await Promise.all(
      pcs.map(() => harness.request('GET', `/devices/proof?keyId=${branch.keyId}&nonce=${NONCE}`)),
    );
    expect(proofs.filter((r) => r.status !== 200)).toEqual([]);
  });

  it.each(['blocked', 'removed'])('rule-10 refuses a %s PC and creates nothing', async (status) => {
    const [a, b] = [await newBranch(), await newBranch()];
    const mac = nextMac();
    const added = await hello(a.key, mac);
    await harness.query('UPDATE devices SET status = $2 WHERE id = $1', [
      added.json?.deviceId,
      status,
    ]);
    if (status === 'removed') {
      await harness.query('DELETE FROM hosts WHERE device_id = $1', [added.json?.deviceId]);
    }
    const before = await counts();
    for (const key of [a.key, b.key]) {
      expect(outcome(await hello(key, mac))).toEqual([403, `device_${status}`]);
    }
    expect(await counts()).toEqual(before);
  });

  it('adds a PC that staff allowed again afresh, in the branch of its key', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const mac = nextMac();
    const first = await hello(a.key, mac);
    await harness.query('DELETE FROM hosts WHERE device_id = $1', [first.json?.deviceId]);
    const second = await hello(b.key, mac);
    expect(second.status, second.text).toBe(200);
    expect(second.json).toMatchObject({ deviceId: first.json?.deviceId, branchId: b.id });
    expect(second.json?.stationId).not.toBe(first.json?.stationId);
  });

  it('rule-10 does not move a PC of another branch and returns nothing about it', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const mac = nextMac();
    const added = await hello(a.key, mac, { computerName: 'SECRETNAME' });
    const before = await harness.query('SELECT * FROM devices WHERE id = $1', [
      added.json?.deviceId,
    ]);
    const reply = await hello(b.key, mac, { computerName: 'MOVED' });
    expect(outcome(reply)).toEqual([403, 'device_other_branch']);
    for (const hidden of [added.json?.deviceId, added.json?.stationId, a.id, 'SECRETNAME']) {
      expect(reply.text).not.toContain(String(hidden));
    }
    expect(
      await harness.query('SELECT * FROM devices WHERE id = $1', [added.json?.deviceId]),
    ).toEqual(before);
  });

  it.each(['00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff', '01:00:5e:00:00:01', 'AA:00:00:00:00:01'])(
    'refuses the address %s',
    async (mac) => {
      const before = await counts();
      const reply = await hello(FAKE_KEY, mac);
      expect(reply.status).toBe(400);
      expect(reply.json?.errors).toEqual([{ pointer: '/macAddress', code: 'invalid_value' }]);
      expect(await counts()).toEqual(before);
    },
  );
});

describe('setup codes', () => {
  it('rule-10 shows a code once, keeps only its hash and never logs or audits it', async () => {
    const branch = await harness.createBranch();
    const made = await makeCode(branch);
    expect(made.setupCode).toMatch(/^CLUB1:club\.example\.test:[A-Za-z0-9_-]{43}$/);
    expect(made.reply.headers.get('cache-control')).toBe('no-store');
    await hello(made.key, nextMac());
    const list = await harness.request('GET', `/branches/${branch}/setup-codes`, {
      token: manager.token,
    });
    const stored = await harness.query(
      `SELECT (SELECT jsonb_agg(k) FROM setup_keys k)::text AS keys,
              (SELECT jsonb_agg(a) FROM audit_log a)::text AS audit,
              (SELECT jsonb_agg(i) FROM idempotency_keys i)::text AS idempotency`,
    );
    for (const text of [list.text, JSON.stringify(stored), harness.capture.text]) {
      expect(text).not.toContain(made.key);
    }
    expect(list.json?.items).toEqual([
      { id: made.id, branchId: branch, keyId: made.keyId, createdAt: expect.any(String) as string },
    ]);
  });

  it('allows at most two live codes, also when made at once', async () => {
    const branch = await harness.createBranch();
    const replies = await Promise.all(
      [1, 2, 3, 4].map(() =>
        harness.request('POST', `/branches/${branch}/setup-codes`, { token: manager.token }),
      ),
    );
    expect(replies.map((r) => r.status).sort()).toEqual([201, 201, 409, 409]);
    expect(replies.find((r) => r.status === 409)?.json?.code).toBe('setup_key_limit');
  });

  it('rule-11 revokes once, stops the key at once and frees its place', async () => {
    const branch = await newBranch();
    const revoke = (key: string) =>
      harness.request('POST', `/branches/${branch.id}/setup-codes/${branch.codeId}/revoke`, {
        token: manager.token,
        headers: { 'idempotency-key': key },
      });
    const key = randomUUID();
    const first = await revoke(key);
    expect(first.json?.revokedAt).toEqual(expect.any(String));
    expect((await revoke(key)).text).toBe(first.text);
    expect((await revoke(randomUUID())).json).toEqual(first.json);
    expect(
      await harness.query(
        `SELECT 1 FROM audit_log WHERE action = 'setup_code.revoked' AND entity_id = $1`,
        [branch.codeId],
      ),
    ).toHaveLength(1);
    expect(outcome(await hello(branch.key, nextMac()))).toEqual([401, 'setup_key_invalid']);
    await makeCode(branch.id);
    await makeCode(branch.id);
  });

  it('rule-10 needs devices.manage in the branch, and hides codes of other branches', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const inA = await harness.signedInOperator({
      assignments: [{ permissions: ['devices.manage'], branchId: a.id }],
    });
    const viewer = await harness.signedInOperator({
      assignments: [{ permissions: ['hosts.view', 'hosts.manage'] }],
    });
    const send = (method: string, path: string, as: SignedIn) =>
      harness.request(method, path, { token: as.token });
    expect((await send('POST', `/branches/${a.id}/setup-codes`, viewer)).status).toBe(403);
    expect((await send('GET', `/branches/${a.id}/setup-codes`, viewer)).status).toBe(403);
    expect((await send('POST', `/branches/${b.id}/setup-codes`, inA)).status).toBe(404);
    // The code of branch B under the path of branch A.
    expect(
      (await send('POST', `/branches/${a.id}/setup-codes/${b.codeId}/revoke`, inA)).status,
    ).toBe(404);
    expect(
      await harness.query('SELECT revoked_at FROM setup_keys WHERE id = $1', [b.codeId]),
    ).toEqual([{ revoked_at: null }]);
  });
});

describe('limits', () => {
  const started = async (options: HarnessOptions) => {
    const limited = await ApiHarness.start(options);
    await limited.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
    const as = await limited.signedInOperator({
      assignments: [{ permissions: ['devices.manage'] }],
    });
    const branch = await limited.createBranch();
    return { limited, branch, ...(await makeCode(branch, limited, as)) };
  };

  it('adds only so many new PCs per branch in the window; known ones do not count', async () => {
    const { limited, branch, key } = await started({ pcConfig: { maxNewPerBranch: 3 } });
    try {
      const known = nextMac();
      const replies = await Promise.all(
        [known, nextMac(), nextMac(), nextMac(), nextMac()].map((mac) =>
          hello(key, mac, {}, limited),
        ),
      );
      expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 200, 429, 429]);
      const refused = replies.find((r) => r.status === 429) as ApiReply;
      expect(refused.json?.code).toBe('rate_limited');
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(await rows(branch, limited)).toHaveLength(3);
      const [added] = await rows(branch, limited);
      expect((await hello(key, added?.mac as string, {}, limited)).status).toBe(200);
      await limited.query(`UPDATE devices SET added_at = added_at - interval '11 minutes'`);
      expect((await hello(key, nextMac(), {}, limited)).status).toBe(200);
    } finally {
      await limited.close();
    }
  });

  it('limits requests per address, and refuses a client that is too old', async () => {
    const { limited, key, keyId } = await started({
      pcConfig: { requestBurst: 2, requestsPerSecond: 1, minClientVersion: '2.0.0' },
    });
    try {
      expect(outcome(await hello(key, nextMac(), {}, limited))).toEqual([403, 'client_too_old']);
      await hello(key, nextMac(), {}, limited);
      const third = await hello(key, nextMac(), {}, limited);
      expect(outcome(third)).toEqual([429, 'rate_limited']);
      expect(third.headers.get('retry-after')).toBe('1');
      const ask = () => limited.request('GET', `/devices/proof?keyId=${keyId}&nonce=${NONCE}`);
      expect([(await ask()).status, (await ask()).status, (await ask()).status]).toEqual([
        200, 200, 429,
      ]);
    } finally {
      await limited.close();
    }
  });
});

describe('busy and locked', () => {
  const setUp = async (options: HarnessOptions) => {
    const on = await ApiHarness.start(options);
    await on.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
    const as = await on.signedInOperator({
      assignments: [{ permissions: ['devices.manage', 'branches.manage'] }],
    });
    const branch = await on.createBranch();
    await on.createBranch();
    return { on, as, branch, ...(await makeCode(branch, on, as)) };
  };

  it.each(['revoke', 'archive'])(
    'rule-10 a stream of hellos cannot hold back a %s, and later hellos get 401',
    async (change) => {
      const {
        on,
        as,
        branch,
        key,
        id: codeId,
      } = await setUp({
        pcConfig: { requestBurst: 1_000_000 },
      });
      let stop = false;
      try {
        // Known PCs and new ones, with no gap between one hello and the next.
        const known = Array.from({ length: 12 }, () => nextMac());
        await Promise.all(known.map((mac) => hello(key, mac, {}, on)));
        const seen = new Set<number>();
        const streams = known.map(async (mac) => {
          while (!stop) seen.add((await hello(key, mac, {}, on)).status);
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        const from = performance.now();
        const reply = await on.request(
          'POST',
          change === 'revoke'
            ? `/branches/${branch}/setup-codes/${codeId}/revoke`
            : `/branches/${branch}/archive`,
          { token: as.token, ...(change === 'revoke' ? {} : { body: { version: 1 } }) },
        );
        expect(reply.status, reply.text).toBe(200);
        expect(performance.now() - from).toBeLessThan(4_000);
        expect(outcome(await hello(key, known[0] as string, {}, on))).toEqual([
          401,
          'setup_key_invalid',
        ]);
        expect(outcome(await hello(key, nextMac(), {}, on))).toEqual([401, 'setup_key_invalid']);
        stop = true;
        await Promise.all(streams);
        expect([...seen].filter((status) => status !== 200 && status !== 401)).toEqual([]);
      } finally {
        stop = true;
        await on.close();
      }
    },
  );

  it('answers 429 with Retry-After, never 500, when full, too slow or locked out', async () => {
    const { on, branch, key } = await setUp({ pcConfig: { maxWaiting: 2, waitMs: 200 } });
    try {
      const from = on.capture.raw.length;
      // Another session holds the PC lock of the branch for longer than the lock timeout.
      const replies = await on.sandbox.as(on.sandbox.superUrl(), async (c) => {
        await c.query('BEGIN');
        await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
          `pc-branch:${branch}`,
        ]);
        const sent = await Promise.all(
          Array.from({ length: 12 }, () => hello(key, nextMac(), {}, on)),
        );
        await c.query('ROLLBACK');
        return sent;
      });
      expect(replies.map(outcome)).toEqual(Array(12).fill([429, 'rate_limited']));
      for (const reply of replies) expect(reply.headers.get('retry-after')).toBe('2');
      expect(on.capture.lines.slice(from).filter((l) => l.level === 'error')).toEqual([]);
      expect((await hello(key, nextMac(), {}, on)).status).toBe(200);
    } finally {
      await on.close();
    }
  });

  it('refuses a large body on the public PC routes', async () => {
    const before = await counts();
    for (const path of ['/devices/hello', '/devices/HELLO/']) {
      const reply = await harness.request('POST', path, { body: { setupKey: 'A'.repeat(4_000) } });
      expect(reply.status).toBe(413);
    }
    expect(await counts()).toEqual(before);
  });

  it('rule-10 records where the hello came from', async () => {
    const branch = await newBranch();
    const added = await hello(branch.key, nextMac());
    const [entry] = await harness.query(
      `SELECT changes FROM audit_log WHERE action = 'device.added' AND entity_id = $1`,
      [added.json?.deviceId],
    );
    expect(entry?.changes).toMatchObject({ ipAddress: { new: '127.0.0.1' } });
  });
});

describe('the limit of active PCs per branch', () => {
  const setUp = async (maxActivePerBranch: number) => {
    const on = await ApiHarness.start({ pcConfig: { maxActivePerBranch } });
    await on.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
    const as = await on.signedInOperator({ assignments: [{ permissions: ['devices.manage'] }] });
    const branch = async () => {
      const id = await on.createBranch();
      return { branch: id, key: (await makeCode(id, on, as)).key };
    };
    return { on, ...(await branch()), another: branch };
  };

  const seated = async (on: ApiHarness, branch: string) => (await rows(branch, on)).length;

  it('rule-10 refuses one PC too many with 409 and creates nothing; known PCs are served', async () => {
    const { on, branch, key, another } = await setUp(3);
    try {
      const macs = [nextMac(), nextMac(), nextMac()];
      for (const mac of macs) expect((await hello(key, mac, {}, on)).status).toBe(200);
      const before = await on.query('SELECT count(*)::int AS n FROM devices');
      expect(outcome(await hello(key, nextMac(), {}, on))).toEqual([409, 'device_limit']);
      expect(await on.query('SELECT count(*)::int AS n FROM devices')).toEqual(before);
      expect(await seated(on, branch)).toBe(3);
      for (const mac of macs) expect((await hello(key, mac, {}, on)).status).toBe(200);
      // Each branch has its own limit.
      expect((await hello((await another()).key, nextMac(), {}, on)).status).toBe(200);
    } finally {
      await on.close();
    }
  });

  it('rule-10 does not count blocked or removed PCs, and refuses an allowed-again one', async () => {
    const { on, branch, key } = await setUp(2);
    try {
      const [first, second] = [nextMac(), nextMac()];
      const a = await hello(key, first, {}, on);
      const b = await hello(key, second, {}, on);
      await on.query(`UPDATE devices SET status = 'blocked' WHERE id = $1`, [a.json?.deviceId]);
      expect((await hello(key, nextMac(), {}, on)).status).toBe(200);
      // Removed: off its seat. Allowed again: active, to be added afresh.
      await on.query(`UPDATE devices SET status = 'removed' WHERE id = $1`, [b.json?.deviceId]);
      await on.query('DELETE FROM hosts WHERE device_id = $1', [b.json?.deviceId]);
      expect((await hello(key, nextMac(), {}, on)).status).toBe(200);
      await on.query(`UPDATE devices SET status = 'active' WHERE id = $1`, [b.json?.deviceId]);
      expect(outcome(await hello(key, second, {}, on))).toEqual([409, 'device_limit']);
      expect(await seated(on, branch)).toBe(3);
    } finally {
      await on.close();
    }
  });

  it('rule-11 holds when hellos arrive together', async () => {
    const { on, branch, key } = await setUp(5);
    try {
      const replies = await Promise.all(
        Array.from({ length: 20 }, () => hello(key, nextMac(), {}, on)),
      );
      expect(replies.filter((r) => r.status === 200)).toHaveLength(5);
      expect(replies.filter((r) => r.status !== 200).map(outcome)).toEqual(
        Array(15).fill([409, 'device_limit']),
      );
      expect(await seated(on, branch)).toBe(5);
    } finally {
      await on.close();
    }
  });
});
