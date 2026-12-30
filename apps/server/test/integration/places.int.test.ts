import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiHarness, type SignedIn } from './api-harness.js';

/** P2-07: host groups, stations and layouts. */

let harness: ApiHarness;
let manager: SignedIn;
let branch: string;
let other: string;

beforeAll(async () => {
  harness = await ApiHarness.start();
  await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Test Club')`);
  branch = await harness.createBranch();
  other = await harness.createBranch();
  manager = await harness.signedInOperator({
    assignments: [{ permissions: ['hosts.view', 'hosts.manage'] }],
  });
});

afterAll(async () => {
  await harness?.close();
});

const call = (
  method: string,
  path: string,
  body?: unknown,
  as = manager,
  key: string = randomUUID(),
) =>
  harness.request(method, `/branches/${path}`, {
    token: as.token,
    ...(body === undefined ? {} : { body }),
    ...(method === 'POST' ? { headers: { 'idempotency-key': key } } : {}),
  });

async function station(number: number, inBranch = branch): Promise<string> {
  const [row] = await harness.query(
    `INSERT INTO stations (id, branch_id, number, name)
     VALUES (uuidv7(), $1, $2, 'Seat ' || $2::int) RETURNING id`,
    [inBranch, number],
  );
  return row?.id as string;
}

const audited = async (entityId: string): Promise<string[]> =>
  (
    await harness.query('SELECT action FROM audit_log WHERE entity_id = $1 ORDER BY action', [
      entityId,
    ])
  ).map((row) => row.action as string);

describe('P2-07 host groups', () => {
  it('creates once per key, renames with a version, and deletes only when unused', async () => {
    const key = randomUUID();
    const made = await call('POST', `${branch}/host-groups`, { name: 'VIP' }, manager, key);
    expect(made.status, made.text).toBe(201);
    const again = await call('POST', `${branch}/host-groups`, { name: 'VIP' }, manager, key);
    expect(again.json).toEqual(made.json);
    const id = made.json?.id as string;

    const taken = await call('POST', `${branch}/host-groups`, { name: 'vip' });
    expect(taken.json?.code).toBe('host_group_name_taken');
    for (const name of [' VIP', 'VIP ', 'V  IP']) {
      expect((await call('POST', `${branch}/host-groups`, { name })).status).toBe(400);
    }
    const stale = await call('PATCH', `${branch}/host-groups/${id}`, { version: 9, name: 'A' });
    expect(stale.json?.code).toBe('stale_version');
    const renamed = await call('PATCH', `${branch}/host-groups/${id}`, { version: 1, name: 'A' });
    expect(renamed.json).toMatchObject({ name: 'A', version: 2 });

    const seat = await station(50);
    const moved = await call('PATCH', `${branch}/stations/${seat}`, {
      version: 1,
      hostGroupId: id,
    });
    expect(moved.json).toMatchObject({ hostGroupId: id, version: 2 });
    const used = await call('DELETE', `${branch}/host-groups/${id}?version=2`);
    expect(used.json?.code).toBe('host_group_in_use');
    await call('PATCH', `${branch}/stations/${seat}`, { version: 2, hostGroupId: null });
    expect((await call('DELETE', `${branch}/host-groups/${id}?version=2`)).status).toBe(204);
    expect(await audited(id)).toEqual([
      'host_group.created',
      'host_group.deleted',
      'host_group.updated',
    ]);
  });
});

describe('P2-07 stations and layouts', () => {
  it('keeps numbers unique, and retires a seat off its group and layouts', async () => {
    const first = await station(1);
    const second = await station(2);
    const taken = await call('PATCH', `${branch}/stations/${second}`, { version: 1, number: 1 });
    expect(taken.json?.code).toBe('station_number_taken');

    const items = [{ stationId: first, x: 1, y: 2, rotation: 0 }];
    const a = await call('POST', `${branch}/layouts`, { name: 'Floor A', items });
    const b = await call('POST', `${branch}/layouts`, { name: 'Floor B', items });
    expect([a.status, b.status], a.text + b.text).toEqual([201, 201]);

    const foreign = await station(1, other);
    for (const bad of [[{ stationId: foreign, x: 0, y: 0, rotation: 0 }], [...items, ...items]]) {
      const reply = await call('PATCH', `${branch}/layouts/${a.json?.id as string}`, {
        version: 1,
        items: bad,
      });
      expect(reply.status, reply.text).toBe(400);
    }

    expect((await call('DELETE', `${branch}/stations/${first}?version=1`)).status).toBe(204);
    const layouts = await call('GET', `${branch}/layouts`);
    expect(layouts.json?.items).toEqual([
      expect.objectContaining({ items: [], version: 2 }),
      expect.objectContaining({ items: [], version: 2 }),
    ]);
    const gone = await call('PATCH', `${branch}/stations/${first}`, { version: 2, name: 'X' });
    expect(gone.json?.code).toBe('station_retired');
    const all = await call('GET', `${branch}/stations?includeRetired=true`);
    expect(all.text).toContain(first);
    expect((await call('GET', `${branch}/stations`)).text).not.toContain(first);
    // The number is free again.
    const reused = await call('PATCH', `${branch}/stations/${second}`, { version: 1, number: 1 });
    expect(reused.status, reused.text).toBe(200);
    expect(await audited(first)).toEqual(['station.retired']);
  });

  it('does not retire a seat that has a PC', async () => {
    const seat = await station(60);
    const [device] = await harness.query(
      `INSERT INTO devices (id, branch_id, mac_address) VALUES (uuidv7(), $1, '02:00:00:00:00:60')
       RETURNING id`,
      [branch],
    );
    await harness.query(
      'INSERT INTO hosts (station_id, branch_id, device_id) VALUES ($1, $2, $3)',
      [seat, branch, device?.id],
    );
    const reply = await call('DELETE', `${branch}/stations/${seat}?version=1`);
    expect(reply.json?.code).toBe('station_has_pc');
  });

  it('needs devices.manage to open a PC, and hides another branch', async () => {
    const seat = await station(70);
    for (const body of [{ lockMode: 'lock_off' }, { trialReleaseMinutes: 5 }]) {
      const reply = await call('PATCH', `${branch}/stations/${seat}`, { version: 1, ...body });
      expect(reply.status).toBe(403);
    }
    const both = await harness.signedInOperator({
      assignments: [{ permissions: ['hosts.manage', 'devices.manage'], branchId: branch }],
    });
    const opened = await call(
      'PATCH',
      `${branch}/stations/${seat}`,
      { version: 1, lockMode: 'lock_off', trialReleaseMinutes: 5 },
      both,
    );
    expect(opened.status, opened.text).toBe(200);
    const back = await call('PATCH', `${branch}/stations/${seat}`, {
      version: 2,
      lockMode: 'follow_image',
      trialReleaseMinutes: null,
    });
    expect(back.status, back.text).toBe(200);
    expect(back.json).not.toHaveProperty('trialReleaseMinutes');

    const theirs = await station(70, other);
    const path = `${branch}/stations/${theirs}`;
    expect((await call('PATCH', path, { version: 1, name: 'X' })).status).toBe(404);
    expect((await call('DELETE', `${path}?version=1`)).status).toBe(404);
  });
});
