import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LiveHosts } from '../../src/modules/devices/index.js';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

/** P2-35: device tokens, block, allow again, remove and replace (ADR 0023, 0027). */

let harness: ApiHarness;
let manager: SignedIn;
let macs = 0;

const nextMac = (): string => {
  const n = ++macs;
  return `02:00:00:01:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
};

beforeAll(async () => {
  harness = await ApiHarness.start();
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  manager = await harness.signedInOperator({
    assignments: [{ permissions: ['devices.manage', 'hosts.view', 'audit.view'] }],
  });
});

afterAll(async () => {
  await harness?.close();
});

const outcome = (reply: ApiReply) => [reply.status, reply.json?.code];

async function newBranch(on = harness, as = manager) {
  const id = await on.createBranch();
  const reply = await on.request('POST', `/branches/${id}/setup-codes`, { token: as.token });
  expect(reply.status, reply.text).toBe(201);
  const key = (reply.json?.setupCode as string).split(':').pop() as string;
  return { id, key, codeId: reply.json?.id as string };
}

const hello = (setupKey: string, macAddress: string, on = harness) =>
  on.request('POST', '/devices/hello', {
    body: { setupKey, macAddress, clientVersion: '1.0.0' },
  });

const token = (setupKey: string, macAddress: string, bootId: string = randomUUID(), on = harness) =>
  on.request('POST', '/devices/token', {
    body: { setupKey, macAddress, bootId, clientVersion: '1.0.0' },
  });

const me = (accessToken: string, on = harness) =>
  on.request('GET', '/devices/me', { token: accessToken });

/** A PC of the branch, added and holding a token. */
async function newPc(branch: { id: string; key: string }, on = harness) {
  const mac = nextMac();
  const added = await hello(branch.key, mac, on);
  expect(added.status, added.text).toBe(200);
  const bootId = randomUUID();
  const reply = await token(branch.key, mac, bootId, on);
  expect(reply.status, reply.text).toBe(200);
  return {
    mac,
    bootId,
    id: added.json?.deviceId as string,
    stationId: added.json?.stationId as string,
    token: reply.json?.accessToken as string,
  };
}

async function sit(branch: string, stationId: string): Promise<string> {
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
  return session?.id as string;
}

const endOf = async (sessionId: string) =>
  (
    await harness.query(
      `SELECT s.status, s.end_reason, e.host_group_id,
              (SELECT count(*) FROM session_events x WHERE x.session_id = s.id)::int AS events
       FROM sessions s LEFT JOIN session_events e ON e.session_id = s.id WHERE s.id = $1`,
      [sessionId],
    )
  )[0];

const change = (
  branch: string,
  device: string,
  action: 'block' | 'allow' | 'remove' | 'replace',
  body: Record<string, unknown>,
  options: { as?: SignedIn; key?: string; on?: ApiHarness } = {},
) =>
  (options.on ?? harness).request('POST', `/branches/${branch}/devices/${device}/${action}`, {
    token: (options.as ?? manager).token,
    body,
    ...(options.key === undefined ? {} : { headers: { 'idempotency-key': options.key } }),
  });

const list = async (branch: string, query = '', as = manager) => {
  const reply = await harness.request('GET', `/branches/${branch}/devices${query}`, {
    token: as.token,
  });
  expect(reply.status, reply.text).toBe(200);
  return reply.json?.items as Record<string, unknown>[];
};

const audited = async (device: string) =>
  (
    await harness.query(
      `SELECT action FROM audit_log WHERE entity_id = $1 AND actor_type = 'operator' ORDER BY action`,
      [device],
    )
  ).map((row) => row.action);

describe('device tokens', () => {
  it('rule-10 lasts 10 minutes, names the PC and is kept nowhere', async () => {
    const branch = await newBranch();
    const mac = nextMac();
    const added = await hello(branch.key, mac);
    const before = await harness.query('SELECT count(*)::int AS n FROM audit_log');
    const reply = await token(branch.key, mac);
    expect(reply.json).toMatchObject({ expiresInSeconds: 600, device: added.json });
    expect(reply.headers.get('cache-control')).toBe('no-store');
    const access = reply.json?.accessToken as string;
    expect((await me(access)).json).toEqual(added.json);
    expect(await harness.query('SELECT count(*)::int AS n FROM audit_log')).toEqual(before);
    expect(harness.capture.text).not.toContain(access);

    const start = harness.clock.now();
    try {
      harness.clock.advance(601_000);
      expect(outcome(await me(access))).toEqual([401, 'unauthenticated']);
    } finally {
      harness.clock.set(start);
    }
  });

  it('rule-10 is refused without a live key of the branch and an active PC', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const pc = await newPc(a);
    expect(outcome(await token('A'.repeat(43), pc.mac))).toEqual([401, 'setup_key_invalid']);
    expect(outcome(await token(a.key, nextMac()))).toEqual([401, 'device_unknown']);
    expect(outcome(await token(b.key, pc.mac))).toEqual([401, 'device_unknown']);
    await harness.query(`UPDATE devices SET status = 'blocked' WHERE id = $1`, [pc.id]);
    expect(outcome(await token(a.key, pc.mac))).toEqual([403, 'device_blocked']);
    // A key of another branch learns nothing about it.
    expect(outcome(await token(b.key, pc.mac))).toEqual([401, 'device_unknown']);
    await harness.query(`UPDATE devices SET status = 'removed' WHERE id = $1`, [pc.id]);
    expect(outcome(await token(a.key, pc.mac))).toEqual([403, 'device_removed']);
    expect(outcome(await me(manager.token))).toEqual([401, 'unauthenticated']);
  });

  it('rule-10 stops at once when its setup key is revoked', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    const revoked = await harness.request(
      'POST',
      `/branches/${branch.id}/setup-codes/${branch.codeId}/revoke`,
      { token: manager.token },
    );
    expect(revoked.status).toBe(200);
    expect(outcome(await me(pc.token))).toEqual([401, 'setup_key_invalid']);
    expect(outcome(await token(branch.key, pc.mac))).toEqual([401, 'setup_key_invalid']);
  });

  it('flags and refuses a second boot while the socket of the first is live', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    const second = randomUUID();
    const early = (await token(branch.key, pc.mac, second)).json?.accessToken as string;
    const live = harness.app.get(LiveHosts);
    live.connected(pc.id, pc.bootId, 'stand-in');
    try {
      expect((await list(branch.id))[0]?.duplicate).toBe(false);
      expect(outcome(await token(branch.key, pc.mac, second))).toEqual([409, 'duplicate_device']);
      expect((await list(branch.id))[0]?.duplicate).toBe(true);
      expect(outcome(await me(early))).toEqual([409, 'duplicate_device']);
      expect((await me(pc.token)).status).toBe(200);
      expect((await token(branch.key, pc.mac, pc.bootId)).status).toBe(200);
    } finally {
      live.disconnected(pc.id, 'stand-in');
    }
    expect((await token(branch.key, pc.mac, second)).status).toBe(200);
  });

  it('lets a new boot in once the old socket has been silent for 30 s', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    const live = harness.app.get(LiveHosts);
    live.connected(pc.id, pc.bootId, 'stand-in');
    const real = performance.now.bind(performance);
    try {
      expect((await token(branch.key, pc.mac)).status).toBe(409);
      vi.spyOn(performance, 'now').mockImplementation(() => real() + 31_000);
      expect((await token(branch.key, pc.mac)).status).toBe(200);
    } finally {
      vi.restoreAllMocks();
      live.disconnected(pc.id, 'stand-in');
    }
  });

  it.each(['active', 'pending'])(
    'rule-01 a token request leaves an %s session and last_seen_at as they are',
    async (status) => {
      const branch = await newBranch();
      const pc = await newPc(branch);
      const session = await sit(branch.id, pc.stationId);
      if (status === 'pending') {
        await harness.query(
          `UPDATE sessions SET status = 'pending', pending_since = now() WHERE id = $1`,
          [session],
        );
      }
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
      // A new boot id, as after a reboot; then one refused because another boot's socket is live.
      const reply = await token(branch.key, pc.mac);
      expect(reply.status).toBe(200);
      expect((await me(reply.json?.accessToken as string)).status).toBe(200);
      const live = harness.app.get(LiveHosts);
      live.connected(pc.id, pc.bootId, 'stand-in');
      try {
        expect(outcome(await token(branch.key, pc.mac))).toEqual([409, 'duplicate_device']);
      } finally {
        live.disconnected(pc.id, 'stand-in');
      }
      expect(await state()).toEqual(before);
    },
  );

  it('serves 200 PCs asking at once', async () => {
    const branch = await newBranch();
    const pcs = Array.from({ length: 200 }, () => nextMac());
    await Promise.all(pcs.map((mac) => hello(branch.key, mac)));
    const tokens = await Promise.all(pcs.map((mac) => token(branch.key, mac)));
    expect(tokens.filter((r) => r.status !== 200).map((r) => r.text)).toEqual([]);
    const seen = await Promise.all(tokens.map((r) => me(r.json?.accessToken as string)));
    expect(seen.filter((r) => r.status !== 200).map((r) => r.text)).toEqual([]);
  });
});

describe('block and allow again', () => {
  it('rule-10 keeps the seat, ends the session and refuses the PC until allowed', async () => {
    const branch = await newBranch();
    const pc = await newPc(branch);
    const session = await sit(branch.id, pc.stationId);
    const key = randomUUID();
    const blocked = await change(branch.id, pc.id, 'block', { version: 1 }, { key });
    expect(blocked.json).toMatchObject({ status: 'blocked', stationId: pc.stationId, version: 2 });
    expect(await endOf(session)).toMatchObject({
      status: 'ended',
      end_reason: 'pc_blocked',
      events: 1,
    });
    expect(outcome(await me(pc.token))).toEqual([403, 'device_blocked']);
    expect(outcome(await hello(branch.key, pc.mac))).toEqual([403, 'device_blocked']);
    expect(await list(branch.id, '?status=blocked')).toHaveLength(1);
    expect(await list(branch.id, '?status=removed')).toHaveLength(0);

    expect((await change(branch.id, pc.id, 'block', { version: 1 }, { key })).json).toEqual(
      blocked.json,
    );
    expect(outcome(await change(branch.id, pc.id, 'block', { version: 1 }))).toEqual([
      409,
      'stale_version',
    ]);
    expect((await change(branch.id, pc.id, 'block', { version: 2 })).json).toEqual(blocked.json);

    const allowed = await change(branch.id, pc.id, 'allow', { version: 2 });
    expect(allowed.json).toMatchObject({ status: 'active', stationId: pc.stationId, version: 3 });
    expect((await me(pc.token)).status).toBe(200);
    expect(await audited(pc.id)).toEqual(['device.allowed', 'device.blocked']);
  });

  it('rule-10 does not allow one PC more than the branch may hold', async () => {
    const on = await ApiHarness.start({ pcConfig: { maxActivePerBranch: 2 } });
    try {
      await on.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
      const as = await on.signedInOperator({ assignments: [{ permissions: ['devices.manage'] }] });
      const branch = await newBranch(on, as);
      const first = await newPc(branch, on);
      await newPc(branch, on);
      const options = { as, on };
      expect((await change(branch.id, first.id, 'block', { version: 1 }, options)).status).toBe(
        200,
      );
      await newPc(branch, on);
      expect(outcome(await change(branch.id, first.id, 'allow', { version: 2 }, options))).toEqual([
        409,
        'device_limit',
      ]);
      expect(outcome(await me(first.token, on))).toEqual([403, 'device_blocked']);
    } finally {
      await on.close();
    }
  });

  it('rule-10 is not held back by a stream of hellos and token requests', async () => {
    const on = await ApiHarness.start({ pcConfig: { requestBurst: 1_000_000 } });
    let stop = false;
    try {
      await on.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
      const as = await on.signedInOperator({ assignments: [{ permissions: ['devices.manage'] }] });
      const branch = await newBranch(on, as);
      const pc = await newPc(branch, on);
      const seen = new Set<number>();
      const streams = Array.from({ length: 12 }, async (_, i) => {
        while (!stop) {
          const reply = await (i % 2 === 0
            ? hello(branch.key, pc.mac, on)
            : token(branch.key, pc.mac, pc.bootId, on));
          seen.add(reply.status);
        }
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const from = performance.now();
      const reply = await change(branch.id, pc.id, 'block', { version: 1 }, { as, on });
      expect(reply.status, reply.text).toBe(200);
      expect(performance.now() - from).toBeLessThan(4_000);
      expect(outcome(await token(branch.key, pc.mac, pc.bootId, on))).toEqual([
        403,
        'device_blocked',
      ]);
      stop = true;
      await Promise.all(streams);
      expect([...seen].filter((status) => status !== 200 && status !== 403)).toEqual([]);
    } finally {
      stop = true;
      await on.close();
    }
  });
});

describe('remove', () => {
  it('rule-10 takes the seat off the map; the PC stays away until allowed', async () => {
    const [branch, other] = [await newBranch(), await newBranch()];
    const pc = await newPc(branch);
    const [group] = await harness.query(
      `INSERT INTO host_groups (id, branch_id, name) VALUES (uuidv7(), $1, 'VIP') RETURNING id`,
      [branch.id],
    );
    await harness.query('UPDATE stations SET host_group_id = $2 WHERE id = $1', [
      pc.stationId,
      group?.id,
    ]);
    const [layout] = await harness.query(
      `INSERT INTO layouts (id, branch_id, name) VALUES (uuidv7(), $1, 'Floor') RETURNING id`,
      [branch.id],
    );
    await harness.query(
      `INSERT INTO layout_items (layout_id, station_id, branch_id, x, y) VALUES ($1, $2, $3, 1, 1)`,
      [layout?.id, pc.stationId, branch.id],
    );
    const session = await sit(branch.id, pc.stationId);

    const removed = await change(branch.id, pc.id, 'remove', { version: 1 });
    expect(removed.json).toMatchObject({ status: 'removed', version: 2 });
    expect(removed.json).not.toHaveProperty('stationId');
    expect(await endOf(session)).toMatchObject({
      end_reason: 'pc_removed',
      host_group_id: group?.id,
    });
    expect(
      await harness.query(
        `SELECT retired, host_group_id,
                (SELECT count(*) FROM layout_items WHERE station_id = $1)::int AS items
         FROM stations WHERE id = $1`,
        [pc.stationId],
      ),
    ).toEqual([{ retired: true, host_group_id: null, items: 0 }]);
    expect(outcome(await me(pc.token))).toEqual([403, 'device_removed']);
    expect(outcome(await hello(branch.key, pc.mac))).toEqual([403, 'device_removed']);
    expect(outcome(await change(branch.id, pc.id, 'block', { version: 2 }))).toEqual([
      409,
      'device_removed',
    ]);

    expect((await change(branch.id, pc.id, 'allow', { version: 2 })).status).toBe(200);
    expect(outcome(await me(pc.token))).toEqual([401, 'device_unknown']);
    expect(outcome(await token(other.key, pc.mac))).toEqual([401, 'device_unknown']);
    const again = await hello(other.key, pc.mac);
    expect(again.json).toMatchObject({ deviceId: pc.id, branchId: other.id });
    // A token of the old branch is of no use, and staff there no longer reach the PC.
    expect(outcome(await me(pc.token))).toEqual([401, 'setup_key_invalid']);
    expect((await change(branch.id, pc.id, 'block', { version: 3 })).status).toBe(404);
    expect(await audited(pc.id)).toEqual(['device.allowed', 'device.removed']);
  });
});

describe('replace', () => {
  const retired = async (stationId: string) =>
    (await harness.query('SELECT retired FROM stations WHERE id = $1', [stationId]))[0]?.retired;

  it('rule-10 moves the new address onto the old seat and removes the old address', async () => {
    const branch = await newBranch();
    const old = await newPc(branch);
    const added = await newPc(branch);
    const replaced = await change(branch.id, added.id, 'replace', {
      version: 1,
      stationId: old.stationId,
    });
    expect(replaced.json).toMatchObject({ status: 'active', stationId: old.stationId, version: 2 });
    expect([await retired(old.stationId), await retired(added.stationId)]).toEqual([false, true]);
    expect((await me(added.token)).json).toMatchObject({ stationId: old.stationId });
    expect(outcome(await me(old.token))).toEqual([403, 'device_removed']);
    expect(await audited(added.id)).toEqual(['device.replaced']);
    expect(await audited(old.id)).toEqual(['device.removed']);
  });

  it('refuses a seat in use, of another branch, retired, or its own', async () => {
    const [branch, other] = [await newBranch(), await newBranch()];
    const [old, added, gone, theirs] = [
      await newPc(branch),
      await newPc(branch),
      await newPc(branch),
      await newPc(other),
    ];
    await change(branch.id, gone.id, 'remove', { version: 1 });
    const onto = (stationId: string) =>
      change(branch.id, added.id, 'replace', { version: 1, stationId });
    for (const seat of [theirs.stationId, added.stationId, randomUUID()]) {
      const reply = await onto(seat);
      expect(reply.json?.errors).toEqual([{ pointer: '/stationId', code: 'invalid_value' }]);
    }
    expect(outcome(await onto(gone.stationId))).toEqual([409, 'station_retired']);
    for (const seat of [old.stationId, added.stationId]) {
      const session = await sit(branch.id, seat);
      expect(outcome(await onto(old.stationId))).toEqual([409, 'station_in_use']);
      await harness.query(
        `UPDATE sessions SET status = 'ended', ended_at = now(), end_reason = 'signed_out'
         WHERE id = $1`,
        [session],
      );
    }
    expect((await onto(old.stationId)).status).toBe(200);
  });
});

describe('permissions', () => {
  it('rule-10 needs devices.manage in the branch; hosts.view may only look', async () => {
    const [a, b] = [await newBranch(), await newBranch()];
    const pc = await newPc(a);
    const theirs = await newPc(b);
    const viewer = await harness.signedInOperator({
      assignments: [{ permissions: ['hosts.view', 'hosts.manage'] }],
    });
    const inA = await harness.signedInOperator({
      assignments: [{ permissions: ['devices.manage'], branchId: a.id }],
    });
    expect(await list(a.id, '', viewer)).toHaveLength(1);
    for (const action of ['block', 'allow', 'remove', 'replace'] as const) {
      const body = { version: 1, ...(action === 'replace' ? { stationId: pc.stationId } : {}) };
      expect((await change(a.id, pc.id, action, body, { as: viewer })).status).toBe(403);
      expect((await change(b.id, theirs.id, action, body, { as: inA })).status).toBe(404);
      expect((await change(a.id, theirs.id, action, body, { as: inA })).status).toBe(404);
    }
    expect(await audited(pc.id)).toEqual([]);
    expect(await audited(theirs.id)).toEqual([]);
  });
});
