// Acceptance tests of P2-35 (PC tokens, block, remove and replace), written from its criteria, the
// contract and ADRs 0023 and 0027, not from the builder's code. The one internal seam used is
// LiveHosts, standing in for the host socket, which arrives with P2-10.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LiveHosts } from '../../src/modules/devices/index.js';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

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

const nextMac = (): string => {
  const n = ++macs;
  return `02:bb:00:00:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
};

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

afterEach(() => {
  vi.restoreAllMocks();
});

const outcome = (reply: ApiReply) => [reply.status, reply.json?.code];

async function makeKey(branch: string) {
  const reply = await harness.request('POST', `/branches/${branch}/setup-codes`, {
    token: manager.token,
  });
  expect(reply.status, reply.text).toBe(201);
  return {
    key: (reply.json?.setupCode as string).split(':').pop() as string,
    codeId: reply.json?.id as string,
  };
}

async function newBranch() {
  const id = await harness.createBranch();
  return { id, ...(await makeKey(id)) };
}

const hello = (setupKey: string, macAddress: string) =>
  harness.request('POST', '/devices/hello', {
    body: { setupKey, macAddress, clientVersion: '1.0.0' },
  });

const token = (setupKey: string, macAddress: string, bootId: string = randomUUID()) =>
  harness.request('POST', '/devices/token', {
    body: { setupKey, macAddress, bootId, clientVersion: '1.0.0' },
  });

const me = (accessToken: string) => harness.request('GET', '/devices/me', { token: accessToken });

async function newPc(branch: { id: string; key: string }) {
  const mac = nextMac();
  const added = await hello(branch.key, mac);
  expect(added.status, added.text).toBe(200);
  const bootId = randomUUID();
  const reply = await token(branch.key, mac, bootId);
  expect(reply.status, reply.text).toBe(200);
  return {
    mac,
    bootId,
    id: added.json?.deviceId as string,
    stationId: added.json?.stationId as string,
    token: reply.json?.accessToken as string,
  };
}

type Action = 'block' | 'allow' | 'remove' | 'replace';

const change = (
  branch: string,
  device: string,
  action: Action,
  body: unknown,
  options: { as?: SignedIn; key?: string } = {},
) =>
  harness.request('POST', `/branches/${branch}/devices/${device}/${action}`, {
    token: (options.as ?? manager).token,
    body,
    ...(options.key === undefined ? {} : { headers: { 'idempotency-key': options.key } }),
  });

const deviceRow = async (id: string) =>
  (await harness.query('SELECT * FROM devices WHERE id = $1', [id]))[0] as {
    status: string;
    version: number;
    branch_id: string;
    mac_address: string;
    last_seen_at: Date | null;
  };

/** The action with the version the PC has now. */
const act = async (branch: string, device: string, action: Exclude<Action, 'replace'>) =>
  change(branch, device, action, { version: (await deviceRow(device)).version });

const listed = async (branch: string, query = '') => {
  const reply = await harness.request('GET', `/branches/${branch}/devices${query}`, {
    token: manager.token,
  });
  expect(reply.status, reply.text).toBe(200);
  matches('DeviceList', reply.json);
  return reply.json?.items as Record<string, unknown>[];
};

const listedOne = async (branch: string, device: string) =>
  (await listed(branch)).find((d) => d.id === device);

async function sit(branch: string, stationId: string, status = 'active'): Promise<string> {
  const [customer] = await harness.query(
    `INSERT INTO customers (id, home_branch_id, kind, display_name)
     VALUES (uuidv7(), $1, 'guest', 'Guest') RETURNING id`,
    [branch],
  );
  const [session] = await harness.query(
    `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
     VALUES (uuidv7(), $1, $2, $3, 'pc', uuidv7()) RETURNING id`,
    [branch, stationId, customer?.id],
  );
  if (status === 'pending') {
    await harness.query(
      `UPDATE sessions SET status = 'pending', pending_since = now() WHERE id = $1`,
      [session?.id],
    );
  }
  return session?.id as string;
}

const sessionRow = async (id: string) =>
  (
    await harness.query(
      `SELECT status, end_reason, ended_at IS NOT NULL AS ended,
              (SELECT count(*) FROM session_events e WHERE e.session_id = s.id)::int AS events
       FROM sessions s WHERE id = $1`,
      [id],
    )
  )[0];

const seat = async (stationId: string) =>
  (
    await harness.query(
      `SELECT retired, number, name,
              (SELECT count(*) FROM hosts h WHERE h.station_id = s.id)::int AS hosts
       FROM stations s WHERE id = $1`,
      [stationId],
    )
  )[0];

const auditOf = (device: string) =>
  harness.query(
    `SELECT action, actor_id, branch_id FROM audit_log
     WHERE entity_id = $1 AND actor_type = 'operator'`,
    [device],
  );

describe('device tokens', () => {
  it('rule-10 answers as the contract says, for 10 minutes at most', async () => {
    const branch = await newBranch();
    const mac = nextMac();
    await hello(branch.key, mac);
    const start = harness.clock.now();
    const reply = await token(branch.key, mac);
    matches('DeviceTokenResponse', reply.json);
    expect(reply.json?.expiresInSeconds).toBeLessThanOrEqual(600);
    const access = reply.json?.accessToken as string;
    try {
      harness.clock.set(new Date(start.getTime() + 598_000));
      const self = await me(access);
      expect(self.status, self.text).toBe(200);
      matches('DeviceIdentity', self.json);
      harness.clock.set(new Date(start.getTime() + 600_000));
      expect(outcome(await me(access))).toEqual([401, 'unauthenticated']);
    } finally {
      harness.clock.set(start);
    }
  });

  it('rule-10 is kept nowhere: no table and no log line holds it or its hash', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    expect((await me(pc.token)).status).toBe(200);
    const signature = pc.token.split('.').pop() as string;
    expect(signature.length).toBeGreaterThan(20);
    const needles = [pc.token, signature, createHash('sha256').update(pc.token).digest('hex')];
    const tables = await harness.query(
      `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
       WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`,
    );
    expect(tables.length).toBeGreaterThan(10);
    for (const { name } of tables) {
      for (const needle of needles) {
        const hits = await harness.query(
          `SELECT 1 FROM ${String(name)} t WHERE strpos(t::text, $1) > 0 LIMIT 1`,
          [needle],
        );
        expect(hits, String(name)).toEqual([]);
      }
    }
    expect(harness.capture.text).not.toContain(signature);
    expect(harness.capture.text).not.toContain(branch.key);
  });

  it('rule-10 refuses malformed requests and unknown fields', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    const good = {
      setupKey: branch.key,
      macAddress: pc.mac,
      bootId: pc.bootId,
      clientVersion: '1.0.0',
    };
    const bad = [
      { ...good, bootId: undefined },
      { ...good, bootId: 'not-a-boot-id' },
      { ...good, macAddress: 'zz:zz' },
      { ...good, setupKey: undefined },
      { ...good, branchId: branch.id },
    ];
    for (const body of bad) {
      const reply = await harness.request('POST', '/devices/token', { body });
      expect(reply.status, JSON.stringify(Object.keys(body))).toBe(400);
    }
  });

  it('rule-10 refuses a token that was altered, and an operator token', async () => {
    const pc = await newPc(await newBranch());
    const [header, payload, signature] = pc.token.split('.') as [string, string, string];
    const flipped = (signature.startsWith('A') ? 'B' : 'A') + signature.slice(1);
    const unsigned = Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url');
    for (const forged of [`${header}.${payload}.${flipped}`, `${unsigned}.${payload}.`, 'x']) {
      expect(outcome(await me(forged))).toEqual([401, 'unauthenticated']);
    }
    expect((await me(manager.token)).status).toBe(401);
    expect((await harness.request('GET', '/devices/me')).status).toBe(401);
    for (const path of ['/auth/me', `/branches/${randomUUID()}/devices`]) {
      expect((await harness.request('GET', path, { token: pc.token })).status, path).toBe(401);
    }
  });

  it('rule-10 is bound to its setup key: revoking another key of the branch leaves it', async () => {
    const branch = await newBranch();
    const second = await makeKey(branch.id);
    const mac = nextMac();
    await hello(branch.key, mac);
    const bootId = randomUUID();
    const first = (await token(branch.key, mac, bootId)).json?.accessToken as string;
    const other = (await token(second.key, mac, bootId)).json?.accessToken as string;
    const revoked = await harness.request(
      'POST',
      `/branches/${branch.id}/setup-codes/${branch.codeId}/revoke`,
      { token: manager.token },
    );
    expect(revoked.status).toBe(200);
    expect(outcome(await me(first))).toEqual([401, 'setup_key_invalid']);
    expect((await me(other)).status).toBe(200);
  });

  it('rule-10 gives no token with the key of an archived branch', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    await harness.query(`UPDATE branches SET status = 'archived' WHERE id = $1`, [branch.id]);
    expect(outcome(await token(branch.key, pc.mac))).toEqual([401, 'setup_key_invalid']);
    expect((await me(pc.token)).status).not.toBe(200);
  });

  it('rule-10 gives an unknown address nothing and does not add it', async () => {
    const branch = await newBranch();
    const mac = nextMac();
    expect(outcome(await token(branch.key, mac))).toEqual([401, 'device_unknown']);
    expect(await harness.query('SELECT 1 FROM devices WHERE mac_address = $1', [mac])).toEqual([]);
  });
});

describe('a second PC with the same address', () => {
  const live = () => harness.app.get(LiveHosts);
  const later = (ms: number) => {
    const real = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => real() + ms);
  };

  it('rule-11 a socket still counts at 29 s and a heartbeat starts the 30 s again', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    live().connected(pc.id, pc.bootId, 'stand-in');
    try {
      later(29_000);
      expect(outcome(await token(branch.key, pc.mac))).toEqual([409, 'duplicate_device']);
      live().heard(pc.id, 'stand-in');
      vi.restoreAllMocks();
      later(58_000);
      expect(outcome(await token(branch.key, pc.mac))).toEqual([409, 'duplicate_device']);
      vi.restoreAllMocks();
      later(60_000);
      expect((await token(branch.key, pc.mac)).status).toBe(200);
    } finally {
      live().disconnected(pc.id, 'stand-in');
    }
  });

  it('rule-11 a request that proves nothing about this seat does not flag it', async () => {
    const [branch, other] = [await newBranch(), await newBranch()];
    const pc = await newPc(branch);
    live().connected(pc.id, pc.bootId, 'stand-in');
    try {
      expect(outcome(await token('A'.repeat(43), pc.mac))).toEqual([401, 'setup_key_invalid']);
      expect(outcome(await token(other.key, pc.mac))).toEqual([401, 'device_unknown']);
      expect((await token(branch.key, pc.mac, pc.bootId)).status).toBe(200);
      expect((await listedOne(branch.id, pc.id))?.duplicate).toBe(false);
      await act(branch.id, pc.id, 'block');
      expect(outcome(await token(branch.key, pc.mac))).toEqual([403, 'device_blocked']);
    } finally {
      live().disconnected(pc.id, 'stand-in');
    }
  });

  it('rule-11 flags the seat from a request with the token of another boot', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    live().connected(pc.id, randomUUID(), 'stand-in');
    try {
      expect(outcome(await me(pc.token))).toEqual([409, 'duplicate_device']);
      expect((await listedOne(branch.id, pc.id))?.duplicate).toBe(true);
    } finally {
      live().disconnected(pc.id, 'stand-in');
    }
  });
});

describe('a token request changes nothing about the session or the PC', () => {
  it.each(['active', 'pending'])(
    'rule-11 leaves an %s session as it is after a reboot and when refused',
    async (status) => {
      const branch = await newBranch();
      const pc = await newPc(branch);
      const session = await sit(branch.id, pc.stationId, status);
      await harness.query(
        `UPDATE devices SET last_seen_at = now() - interval '1 hour' WHERE id = $1`,
        [pc.id],
      );
      const state = () =>
        harness.query(
          `SELECT to_jsonb(s) AS session, d.last_seen_at,
                  (SELECT count(*) FROM session_events e WHERE e.session_id = s.id)::int AS events
           FROM sessions s, devices d WHERE s.id = $1 AND d.id = $2`,
          [session, pc.id],
        );
      const before = await state();
      const reply = await token(branch.key, pc.mac);
      expect(reply.status).toBe(200);
      expect((await me(reply.json?.accessToken as string)).status).toBe(200);
      expect((await token(branch.key, pc.mac, pc.bootId)).status).toBe(200);
      expect(await state()).toEqual(before);
    },
  );
});

describe('block', () => {
  it.each(['active', 'pending'])(
    'rule-10 ends an %s session, keeps the seat marked, and survives reboots',
    async (status) => {
      const branch = await newBranch();
      const pc = await newPc(branch);
      const neighbour = await newPc(branch);
      const session = await sit(branch.id, pc.stationId, status);
      const theirs = await sit(branch.id, neighbour.stationId);

      const reply = await act(branch.id, pc.id, 'block');
      matches('Device', reply.json);
      expect(reply.json).toMatchObject({ status: 'blocked', stationId: pc.stationId });
      expect(await sessionRow(session)).toEqual({
        status: 'ended',
        end_reason: 'pc_blocked',
        ended: true,
        events: 1,
      });
      expect(await sessionRow(theirs)).toMatchObject({ status: 'active', events: 0 });
      expect(await seat(pc.stationId)).toMatchObject({ retired: false, hosts: 1 });
      expect(await listedOne(branch.id, pc.id)).toMatchObject({
        status: 'blocked',
        stationId: pc.stationId,
      });
      // The next request, and every start after it.
      expect(outcome(await me(pc.token))).toEqual([403, 'device_blocked']);
      expect(outcome(await token(branch.key, pc.mac))).toEqual([403, 'device_blocked']);
      expect(outcome(await hello(branch.key, pc.mac))).toEqual([403, 'device_blocked']);
      expect(await auditOf(pc.id)).toEqual([
        { action: 'device.blocked', actor_id: manager.id, branch_id: branch.id },
      ]);

      // Repeating it changes nothing.
      const row = await deviceRow(pc.id);
      expect((await act(branch.id, pc.id, 'block')).status).toBe(200);
      expect(await deviceRow(pc.id)).toEqual(row);
      expect(await auditOf(pc.id)).toHaveLength(1);
    },
  );

  it('rule-10 sent twice at once blocks once', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    const session = await sit(branch.id, pc.stationId);
    const key = randomUUID();
    const replies = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        change(branch.id, pc.id, 'block', { version: 1 }, i < 3 ? { key } : {}),
      ),
    );
    for (const reply of replies) expect([200, 409], reply.text).toContain(reply.status);
    expect(replies.some((r) => r.status === 200)).toBe(true);
    expect(await deviceRow(pc.id)).toMatchObject({ status: 'blocked', version: 2 });
    expect(await auditOf(pc.id)).toHaveLength(1);
    expect(await sessionRow(session)).toMatchObject({ status: 'ended', events: 1 });
  });

  it('refuses a stale version, a missing version and a PC that does not exist', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    for (const action of ['block', 'allow', 'remove'] as const) {
      expect(outcome(await change(branch.id, pc.id, action, { version: 9 }))).toEqual([
        409,
        'stale_version',
      ]);
      expect((await change(branch.id, pc.id, action, {})).status).toBe(400);
      expect((await change(branch.id, randomUUID(), action, { version: 1 })).status).toBe(404);
    }
    expect(await deviceRow(pc.id)).toMatchObject({ status: 'active', version: 1 });
    expect(await auditOf(pc.id)).toEqual([]);
  });
});

describe('remove', () => {
  it.each(['active', 'pending'])(
    'rule-10 ends an %s session, takes the seat off the map and survives reboots',
    async (status) => {
      const branch = await newBranch();
      const pc = await newPc(branch);
      const session = await sit(branch.id, pc.stationId, status);
      const reply = await act(branch.id, pc.id, 'remove');
      matches('Device', reply.json);
      expect(reply.json).toMatchObject({ status: 'removed' });
      expect(await sessionRow(session)).toEqual({
        status: 'ended',
        end_reason: 'pc_removed',
        ended: true,
        events: 1,
      });
      expect(await seat(pc.stationId)).toMatchObject({ retired: true, hosts: 0 });
      expect(await listedOne(branch.id, pc.id)).toMatchObject({ status: 'removed' });
      expect(outcome(await me(pc.token))).toEqual([403, 'device_removed']);
      expect(outcome(await token(branch.key, pc.mac))).toEqual([403, 'device_removed']);
      expect(outcome(await hello(branch.key, pc.mac))).toEqual([403, 'device_removed']);
      expect(await auditOf(pc.id)).toEqual([
        { action: 'device.removed', actor_id: manager.id, branch_id: branch.id },
      ]);
    },
  );

  it('rule-10 removes a blocked PC too', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    await act(branch.id, pc.id, 'block');
    expect((await act(branch.id, pc.id, 'remove')).status).toBe(200);
    expect(await deviceRow(pc.id)).toMatchObject({ status: 'removed' });
    expect(await seat(pc.stationId)).toMatchObject({ retired: true, hosts: 0 });
  });

  it('rule-10 stays removed while the PC keeps calling', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    const calls = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0 ? hello(branch.key, pc.mac) : token(branch.key, pc.mac),
    );
    const removed = act(branch.id, pc.id, 'remove');
    const replies = await Promise.all(calls);
    expect((await removed).status).toBe(200);
    expect(replies.filter((r) => r.status >= 500).map((r) => r.text)).toEqual([]);
    expect(await deviceRow(pc.id)).toMatchObject({ status: 'removed' });
    expect(await seat(pc.stationId)).toMatchObject({ retired: true, hosts: 0 });
  });
});

describe('allow again', () => {
  it('rule-10 puts a blocked PC back on its seat without reviving the ended session', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    const session = await sit(branch.id, pc.stationId);
    await act(branch.id, pc.id, 'block');
    const reply = await act(branch.id, pc.id, 'allow');
    matches('Device', reply.json);
    expect(reply.json).toMatchObject({ status: 'active', stationId: pc.stationId });
    expect((await token(branch.key, pc.mac)).status).toBe(200);
    expect(await sessionRow(session)).toMatchObject({ status: 'ended', events: 1 });
    // Sorted: the audit clock of the harness stands still, so the rows have no order.
    expect((await auditOf(pc.id)).map((a) => a.action).sort()).toEqual([
      'device.allowed',
      'device.blocked',
    ]);
  });

  it('rule-10 adds a removed PC afresh at its next start, in the branch of its key', async () => {
    const [from, to] = [await newBranch(), await newBranch()];
    const pc = await newPc(from);
    await act(from.id, pc.id, 'remove');
    const reply = await act(from.id, pc.id, 'allow');
    matches('Device', reply.json);
    expect(reply.json).toMatchObject({ status: 'active' });
    expect(reply.json).not.toHaveProperty('stationId');
    // Not before it starts again.
    expect(outcome(await token(to.key, pc.mac))).toEqual([401, 'device_unknown']);
    const again = await hello(to.key, pc.mac);
    expect(again.status, again.text).toBe(200);
    expect(again.json?.branchId).toBe(to.id);
    expect(again.json?.stationId).not.toBe(pc.stationId);
    expect((await token(to.key, pc.mac)).status).toBe(200);
    expect(await seat(again.json?.stationId as string)).toMatchObject({ retired: false, hosts: 1 });
    expect((await me(pc.token)).status).not.toBe(200);
  });
});

describe('replace', () => {
  const replace = async (branch: string, device: string, stationId: string, key?: string) =>
    change(
      branch,
      device,
      'replace',
      { version: (await deviceRow(device)).version, stationId },
      key === undefined ? {} : { key },
    );

  it('rule-10 moves the new address onto the seat, which keeps its number and name', async () => {
    const branch = await newBranch();
    const old = await newPc(branch);
    const added = await newPc(branch);
    const before = await seat(old.stationId);
    const key = randomUUID();
    const body = { version: 1, stationId: old.stationId };
    const reply = await change(branch.id, added.id, 'replace', body, { key });
    matches('Device', reply.json);
    expect(reply.json).toMatchObject({
      id: added.id,
      macAddress: added.mac,
      status: 'active',
      stationId: old.stationId,
    });
    expect(await seat(old.stationId)).toEqual(before);
    expect(await seat(added.stationId)).toMatchObject({ retired: true, hosts: 0 });
    expect(await deviceRow(old.id)).toMatchObject({ status: 'removed' });
    expect(outcome(await token(branch.key, old.mac))).toEqual([403, 'device_removed']);
    expect(outcome(await hello(branch.key, old.mac))).toEqual([403, 'device_removed']);
    expect((await hello(branch.key, added.mac)).json?.stationId).toBe(old.stationId);
    expect(await auditOf(added.id)).toEqual([
      { action: 'device.replaced', actor_id: manager.id, branch_id: branch.id },
    ]);
    // A double click: a keyed repeat answers the PC as it is now (as for operators and members), so
    // the hello above may have moved lastSeenAt.
    const again = await change(branch.id, added.id, 'replace', body, { key });
    expect({ ...again.json, lastSeenAt: undefined }).toEqual({
      ...reply.json,
      lastSeenAt: undefined,
    });
    expect(await auditOf(added.id)).toHaveLength(1);
  });

  it('rule-10 takes over a seat whose PC is blocked', async () => {
    const branch = await newBranch();
    const old = await newPc(branch);
    const added = await newPc(branch);
    await act(branch.id, old.id, 'block');
    expect((await replace(branch.id, added.id, old.stationId)).status).toBe(200);
    expect(await deviceRow(old.id)).toMatchObject({ status: 'removed' });
    expect((await me(added.token)).status).toBe(200);
  });

  it('refuses while either seat has a pending session, and changes nothing', async () => {
    const branch = await newBranch();
    const old = await newPc(branch);
    const added = await newPc(branch);
    for (const taken of [old.stationId, added.stationId]) {
      const session = await sit(branch.id, taken, 'pending');
      expect(outcome(await replace(branch.id, added.id, old.stationId))).toEqual([
        409,
        'station_in_use',
      ]);
      expect(await sessionRow(session)).toMatchObject({ status: 'pending', events: 0 });
      await harness.query(
        `UPDATE sessions SET status = 'ended', ended_at = now(), end_reason = 'signed_out',
                pending_since = NULL WHERE id = $1`,
        [session],
      );
    }
    expect(await deviceRow(old.id)).toMatchObject({ status: 'active', version: 1 });
    expect(await deviceRow(added.id)).toMatchObject({ status: 'active', version: 1 });
  });

  it('refuses a stale version and a removed PC in the path', async () => {
    const branch = await newBranch();
    const old = await newPc(branch);
    const added = await newPc(branch);
    const stale = { version: 7, stationId: old.stationId };
    expect(outcome(await change(branch.id, added.id, 'replace', stale))).toEqual([
      409,
      'stale_version',
    ]);
    await act(branch.id, added.id, 'remove');
    expect(outcome(await replace(branch.id, added.id, old.stationId))).toEqual([
      409,
      'device_removed',
    ]);
    expect(await seat(old.stationId)).toMatchObject({ retired: false, hosts: 1 });
    expect(await deviceRow(old.id)).toMatchObject({ status: 'active' });
  });

  it('rule-10 two new PCs replacing onto one seat leave one PC there', async () => {
    for (let round = 0; round < 3; round++) {
      const branch = await newBranch();
      const old = await newPc(branch);
      const rivals = [await newPc(branch), await newPc(branch)];
      const replies = await Promise.all(
        rivals.map((pc) => replace(branch.id, pc.id, old.stationId)),
      );
      expect(replies.filter((r) => r.status >= 500).map((r) => r.text)).toEqual([]);
      // Both may succeed one after the other; the seat then has the later one only.
      expect(replies.some((r) => r.status === 200)).toBe(true);
      expect(await seat(old.stationId)).toMatchObject({ retired: false, hosts: 1 });
      const orphans = await harness.query(
        `SELECT d.id FROM devices d WHERE d.branch_id = $1 AND d.status = 'active'
         AND NOT EXISTS (SELECT 1 FROM hosts h WHERE h.device_id = d.id)`,
        [branch.id],
      );
      expect(orphans).toEqual([]);
    }
  });
});

describe('permissions', () => {
  it('rule-10 takes devices.manage of the branch of the station, and no other right', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const pc = await newPc(a);
    const added = await newPc(a);
    const elsewhere = await harness.signedInOperator({
      assignments: [
        { permissions: ['devices.manage'], branchId: b.id },
        { permissions: ['hosts.view', 'hosts.manage'], branchId: a.id },
      ],
    });
    const viewer = await harness.signedInOperator({
      assignments: [{ permissions: ['hosts.view', 'hosts.manage'] }],
    });
    for (const action of ['block', 'allow', 'remove', 'replace'] as const) {
      const body = { version: 1, ...(action === 'replace' ? { stationId: pc.stationId } : {}) };
      // The right in another branch does not count here; rows out of reach answer 404 (contracts README).
      for (const branch of [a.id, b.id]) {
        const reply = await change(branch, added.id, action, body, { as: elsewhere });
        expect(outcome(reply), action).toEqual([404, 'not_found']);
      }
      // Without the right in any branch: 403.
      const reply = await change(a.id, added.id, action, body, { as: viewer });
      expect(outcome(reply), action).toEqual([403, 'forbidden']);
    }
    expect(await deviceRow(added.id)).toMatchObject({ status: 'active', version: 1 });
    expect(await auditOf(added.id)).toEqual([]);
  });
});

describe('any order of staff actions', () => {
  it('rule-10 gives a PC access exactly while it is active and has a seat', async () => {
    // A small seeded generator, so a failure is repeatable.
    let seed = 3571;
    const next = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const branch = await newBranch();
    const pc = await newPc(branch);
    let status = 'active';
    let seated = true;
    const trail: string[] = [];
    for (let step = 0; step < 60; step++) {
      const action = (['block', 'allow', 'remove', 'start'] as const)[next(4)] ?? 'start';
      trail.push(action);
      const where = trail.join(' ');
      if (action === 'start') {
        const reply = await hello(branch.key, pc.mac);
        expect(reply.status, where).toBe(status === 'active' ? 200 : 403);
        if (status === 'active') seated = true;
      } else {
        const reply = await act(branch.id, pc.id, action);
        if (action === 'block' && status === 'removed') expect(reply.status, where).toBe(409);
        else {
          expect(reply.status, `${where}: ${reply.text}`).toBe(200);
          status = { block: 'blocked', allow: 'active', remove: 'removed' }[action];
          if (action === 'remove') seated = false;
        }
      }
      const asked = await token(branch.key, pc.mac, pc.bootId);
      expect(asked.status === 200, `${where}: ${asked.text}`).toBe(status === 'active' && seated);
      const hosts = await harness.query('SELECT 1 FROM hosts WHERE device_id = $1', [pc.id]);
      expect(hosts.length, where).toBe(seated ? 1 : 0);
    }
  });
});
