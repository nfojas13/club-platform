import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { PermissionKey } from '@club/contracts';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApiHarness, type ApiReply, type SignedIn } from './api-harness.js';

/**
 * P2-07 acceptance, written from docs/architecture/13-phase-2-tasks.md and the contract, not from
 * the places module.
 */

const document = JSON.parse(
  readFileSync(createRequire(import.meta.url).resolve('@club/contracts/openapi.json'), 'utf8'),
) as {
  paths: Record<
    string,
    Record<
      string,
      {
        operationId?: string;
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
  expect({ valid: validate?.(body), errors: validate?.errors }).toEqual({
    valid: true,
    errors: null,
  });
}

// ------------------------------------------------------------------ set-up

const KEYS: readonly PermissionKey[] = ['hosts.view', 'hosts.manage'];

let h: ApiHarness;
let branch: string;
let other: string;
let staff: SignedIn;
let admin: SignedIn;
let n = 0;

beforeAll(async () => {
  h = await ApiHarness.start();
  await h.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Fake Test Club')`);
});
beforeEach(async () => {
  branch = await h.createBranch();
  other = await h.createBranch();
  staff = await h.signedInOperator({ assignments: [{ permissions: KEYS, branchId: branch }] });
  admin = await h.signedInOperator({
    assignments: [{ permissions: [...KEYS, 'devices.manage'], branchId: branch }],
  });
});
afterAll(async () => {
  await h?.close();
});

type Row = Record<string, unknown>;

const call = (method: string, path: string, body?: unknown, as = staff, key?: string) =>
  h.request(method, path, {
    token: as.token,
    ...(body === undefined ? {} : { body }),
    ...(key === undefined ? {} : { headers: { 'idempotency-key': key } }),
  });
const url = (rest: string, b = branch) => `/branches/${b}/${rest}`;
const outcome = (r: ApiReply) => [r.status, r.json?.code];
const one = async (sql: string, values: unknown[] = []) => (await h.query(sql, values))[0] as Row;
const rowOf = (table: string, id: string) => one(`SELECT * FROM ${table} WHERE id = $1`, [id]);
const audits = (entity: string, action?: string) =>
  h.query(
    `SELECT * FROM audit_log WHERE entity_id = $1 AND ($2::text IS NULL OR action = $2) ORDER BY id`,
    [entity, action ?? null],
  );
const auditCount = async () => Number((await one('SELECT count(*) AS n FROM audit_log')).n);

async function seat(b = branch, more: { number?: number; group?: string } = {}): Promise<string> {
  const number = more.number ?? ++n;
  const row = await one(
    `INSERT INTO stations (id, branch_id, number, name, host_group_id)
     VALUES (uuidv7(), $1, $2, $3, $4) RETURNING id`,
    [b, number, `Seat ${number}`, more.group ?? null],
  );
  return row.id as string;
}
async function makeGroup(name = `Zone ${++n}`, b = branch, as = staff): Promise<Row> {
  const reply = await call('POST', url('host-groups', b), { name }, as);
  expect(reply.status, reply.text).toBe(201);
  return reply.json as Row;
}
async function makeLayout(body: Row = {}, b = branch, as = staff): Promise<Row> {
  const reply = await call('POST', url('layouts', b), { name: `Floor ${++n}`, ...body }, as);
  expect(reply.status, reply.text).toBe(201);
  return reply.json as Row;
}
const patchSeat = (id: string, body: unknown, as = staff, b = branch) =>
  call('PATCH', url(`stations/${id}`, b), body, as);
const retire = (id: string, version = 1, as = staff, b = branch) =>
  call('DELETE', url(`stations/${id}?version=${version}`, b), undefined, as);
const at = (stationId: string, x = 0, y = 0, rotation = 0) => ({ stationId, x, y, rotation });

async function listAll(path: string, as = staff, limit?: number): Promise<Row[]> {
  const items: Row[] = [];
  let cursor: string | undefined;
  do {
    const query = new URL(path, 'http://x');
    if (limit !== undefined) query.searchParams.set('limit', String(limit));
    if (cursor !== undefined) query.searchParams.set('cursor', cursor);
    const reply = await call('GET', `${query.pathname}${query.search}`, undefined, as);
    expect(reply.status, reply.text).toBe(200);
    items.push(...(reply.json?.items as Row[]));
    cursor = (reply.json?.page as { nextCursor?: string }).nextCursor;
  } while (cursor !== undefined);
  return items;
}
const ids = (items: Row[]) => items.map((i) => i.id).sort();

/** Adds a PC through the real hello, so that the seat and the PC are what the server makes. */
async function addPc(computerName?: string): Promise<{ stationId: string; deviceId: string }> {
  const installer = await h.signedInOperator({
    assignments: [{ permissions: ['devices.manage'], branchId: branch }],
  });
  const code = await call('POST', url('setup-codes'), undefined, installer);
  expect(code.status, code.text).toBe(201);
  const setupKey = (code.json?.setupCode as string).split(':').pop();
  const hex = (++n).toString(16).padStart(4, '0');
  const reply = await h.request('POST', '/devices/hello', {
    body: {
      setupKey,
      macAddress: `02:07:00:00:${hex.slice(0, 2)}:${hex.slice(2)}`,
      clientVersion: '1.0.0',
      ...(computerName === undefined ? {} : { computerName }),
    },
  });
  expect(reply.status, reply.text).toBe(200);
  return reply.json as unknown as { stationId: string; deviceId: string };
}

/** An ended session: what makes a seat one "with history". */
async function history(stationId: string): Promise<string> {
  const customer = await one(
    `INSERT INTO customers (id, home_branch_id, kind, display_name)
     VALUES (uuidv7(), $1, 'guest', 'Fake Guest') RETURNING id`,
    [branch],
  );
  const session = await one(
    `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id, status,
                           ended_at, end_reason)
     VALUES (uuidv7(), $1, $2, $3, 'pc', $4, 'ended', now(), 'signed_out') RETURNING id`,
    [branch, stationId, customer.id, randomUUID()],
  );
  return session.id as string;
}

// ------------------------------------------------------------------ host groups

describe('rule-10 host groups', () => {
  it('rule-10 creates, lists and renames with a version, as the contract says, and audits it', async () => {
    const reply = await call('POST', url('host-groups'), { name: 'VIP' });
    expect(reply.status, reply.text).toBe(201);
    assertContractBody('createHostGroup', 201, reply.json);
    const group = reply.json as Row;
    const renamed = await call('PATCH', url(`host-groups/${group.id as string}`), {
      version: group.version,
      name: 'Stage',
    });
    expect(renamed.status, renamed.text).toBe(200);
    assertContractBody('updateHostGroup', 200, renamed.json);
    expect(renamed.json).toMatchObject({ name: 'Stage', branchId: branch });
    expect(renamed.json?.version).toBeGreaterThan(group.version as number);
    const list = await call('GET', url('host-groups'));
    assertContractBody('listHostGroups', 200, list.json);
    expect(list.json?.items).toEqual([renamed.json]);
    const log = await audits(group.id as string);
    expect(log.map((a) => a.action).sort()).toEqual(['host_group.created', 'host_group.updated']);
    for (const entry of log) {
      expect(entry).toMatchObject({ actor_id: staff.id, branch_id: branch });
    }
    const rename = JSON.stringify(log.find((a) => a.action === 'host_group.updated')?.changes);
    expect(rename).toContain('VIP');
    expect(rename).toContain('Stage');
  });

  it('rule-10 a stale version changes nothing', async () => {
    const group = await makeGroup();
    const path = url(`host-groups/${group.id as string}`);
    await call('PATCH', path, { version: group.version, name: 'First' });
    const before = await auditCount();
    expect(outcome(await call('PATCH', path, { version: group.version, name: 'Second' }))).toEqual([
      409,
      'stale_version',
    ]);
    expect(outcome(await call('DELETE', `${path}?version=${String(group.version)}`))).toEqual([
      409,
      'stale_version',
    ]);
    expect((await rowOf('host_groups', group.id as string)).name).toBe('First');
    expect(await auditCount()).toBe(before);
  });

  it('rule-10 a name is unique in a branch ignoring case, and free in another branch', async () => {
    await makeGroup('Arena');
    expect(outcome(await call('POST', url('host-groups'), { name: 'arena' }))).toEqual([
      409,
      'host_group_name_taken',
    ]);
    const second = await makeGroup('Lounge');
    expect(
      outcome(
        await call('PATCH', url(`host-groups/${second.id as string}`), {
          version: second.version,
          name: 'ARENA',
        }),
      ),
    ).toEqual([409, 'host_group_name_taken']);
    const elsewhere = await h.signedInOperator({
      assignments: [{ permissions: KEYS, branchId: other }],
    });
    await makeGroup('Arena', other, elsewhere);
  });

  it('rule-10 eight creates of one name at once make one group, without a 500', async () => {
    const replies = await Promise.all(
      Array.from({ length: 8 }, () => call('POST', url('host-groups'), { name: 'Race' })),
    );
    expect(replies.map((r) => r.status).sort()).toEqual([201, ...Array<number>(7).fill(409)]);
  });

  it('rule-10 a repeated create with the same Idempotency-Key makes one group', async () => {
    const key = randomUUID();
    const first = await call('POST', url('host-groups'), { name: 'Once' }, staff, key);
    const again = await call('POST', url('host-groups'), { name: 'Once' }, staff, key);
    expect([again.status, again.json]).toEqual([201, first.json]);
    expect(await listAll(url('host-groups'))).toHaveLength(1);
    expect(await audits(first.json?.id as string)).toHaveLength(1);
  });

  it('rule-10 a group with a seat, or set for new PCs, is in use; an empty one is deleted', async () => {
    const used = await makeGroup();
    const station = await seat();
    const moved = await patchSeat(station, { version: 1, hostGroupId: used.id });
    expect(moved.status, moved.text).toBe(200);
    const preset = await makeGroup();
    await h.query(
      `INSERT INTO branch_pc_settings (branch_id, default_host_group_id) VALUES ($1, $2)
       ON CONFLICT (branch_id) DO UPDATE SET default_host_group_id = excluded.default_host_group_id`,
      [branch, preset.id],
    );
    for (const group of [used, preset]) {
      const path = url(`host-groups/${group.id as string}?version=1`);
      expect(outcome(await call('DELETE', path))).toEqual([409, 'host_group_in_use']);
      expect(await rowOf('host_groups', group.id as string)).toBeDefined();
      expect(await audits(group.id as string, 'host_group.deleted')).toHaveLength(0);
    }
    const out = await patchSeat(station, { version: moved.json?.version, hostGroupId: null });
    expect(out.status, out.text).toBe(200);
    expect(out.json).not.toHaveProperty('hostGroupId');
    const gone = await call('DELETE', url(`host-groups/${used.id as string}?version=1`));
    expect(gone.status, gone.text).toBe(204);
    expect(await rowOf('host_groups', used.id as string)).toBeUndefined();
    expect(await audits(used.id as string, 'host_group.deleted')).toHaveLength(1);
  });

  it('rule-10 the group of a retired seat is no longer in use', async () => {
    const group = await makeGroup();
    const station = await seat(branch, { group: group.id as string });
    await history(station);
    expect((await retire(station)).status).toBe(204);
    const gone = await call('DELETE', url(`host-groups/${group.id as string}?version=1`));
    expect(gone.status, gone.text).toBe(204);
  });

  it('rule-11 deleting a group while a seat moves into it never breaks either', async () => {
    for (let i = 0; i < 8; i += 1) {
      const group = await makeGroup();
      const station = await seat();
      const [moved, deleted] = await Promise.all([
        patchSeat(station, { version: 1, hostGroupId: group.id }),
        call('DELETE', url(`host-groups/${group.id as string}?version=1`)),
      ]);
      expect(moved.status, moved.text).toBeLessThan(500);
      expect(deleted.status, deleted.text).toBeLessThan(500);
      expect([moved.status === 200, deleted.status === 204]).not.toEqual([true, true]);
    }
  });
});

// ------------------------------------------------------------------ stations

describe('rule-10 rule-11 stations', () => {
  it('rule-10 renames, renumbers and regroups with a version, and audits the change', async () => {
    const group = await makeGroup();
    const station = await seat(branch, { number: 7 });
    const reply = await patchSeat(station, {
      version: 1,
      name: 'Window seat',
      number: 42,
      hostGroupId: group.id,
    });
    expect(reply.status, reply.text).toBe(200);
    assertContractBody('updateStation', 200, reply.json);
    expect(reply.json).toMatchObject({ name: 'Window seat', number: 42, hostGroupId: group.id });
    expect(reply.json?.version).toBeGreaterThan(1);
    const list = await call('GET', url('stations'));
    assertContractBody('listStations', 200, list.json);
    expect(list.json?.items).toEqual([reply.json]);
    const [entry, ...rest] = await audits(station);
    expect(rest).toHaveLength(0);
    expect(entry).toMatchObject({
      action: 'station.updated',
      entity_type: 'station',
      actor_id: staff.id,
      branch_id: branch,
    });
    const changes = JSON.stringify(entry?.changes);
    for (const value of ['Seat 7', 'Window seat', '42', group.id as string]) {
      expect(changes).toContain(value);
    }
  });

  it('rule-10 a number is unique per branch, not across branches', async () => {
    await seat(branch, { number: 1 });
    const second = await seat(branch, { number: 2 });
    await seat(other, { number: 3 });
    expect(outcome(await patchSeat(second, { version: 1, number: 1 }))).toEqual([
      409,
      'station_number_taken',
    ]);
    expect((await rowOf('stations', second)).number).toBe(2);
    expect((await patchSeat(second, { version: 1, number: 3 })).status).toBe(200);
  });

  it('rule-11 seats renumbered to one number at once: one wins, the rest get 409', async () => {
    const seats = [await seat(), await seat(), await seat(), await seat()];
    const replies = await Promise.all(seats.map((s) => patchSeat(s, { version: 1, number: 900 })));
    expect(replies.map(outcome).sort()).toEqual([
      [200, undefined],
      ...Array<unknown[]>(3).fill([409, 'station_number_taken']),
    ]);
  });

  it('rule-11 concurrent edits of one version: one wins, the rest get stale_version', async () => {
    const station = await seat();
    const replies = await Promise.all(
      Array.from({ length: 6 }, (_, i) => patchSeat(station, { version: 1, name: `Edit ${i}` })),
    );
    expect(replies.map(outcome).sort()).toEqual([
      [200, undefined],
      ...Array<unknown[]>(5).fill([409, 'stale_version']),
    ]);
    expect(await audits(station)).toHaveLength(1);
  });

  it('rule-10 refuses leading, trailing and double spaces in every name with 400', async () => {
    const station = await seat();
    const group = await makeGroup();
    const layout = await makeLayout();
    for (const name of [' Lead', 'Trail ', 'Two  spaces', '', 'x'.repeat(101), 'a\u200bb']) {
      const replies = [
        await patchSeat(station, { version: 1, name }),
        await call('POST', url('host-groups'), { name }),
        await call('PATCH', url(`host-groups/${group.id as string}`), { version: 1, name }),
        await call('POST', url('layouts'), { name }),
        await call('PATCH', url(`layouts/${layout.id as string}`), { version: 1, name }),
      ];
      expect([name, ...replies.map((r) => r.status)]).toEqual([name, 400, 400, 400, 400, 400]);
    }
  });

  it('rule-10 refuses numbers, fields and versions outside the contract', async () => {
    const station = await seat();
    for (const body of [
      { version: 1, number: 0 },
      { version: 1, number: 10000 },
      { version: 1, number: 1.5 },
      { version: 1, retired: true },
      { version: 1, serviceState: 'maintenance' },
      { version: 1, deviceId: randomUUID() },
      { version: 1, trialReleaseMinutes: 0 },
      { version: 1, trialReleaseMinutes: 61 },
      { version: 1, lockMode: 'open' },
      { name: 'No version' },
    ]) {
      expect((await patchSeat(station, body, admin)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await rowOf('stations', station)).version).toBe(1);
  });

  it('rule-10 pages through the list and leaves retired seats out unless asked', async () => {
    const seats = [await seat(), await seat(), await seat(), await seat(), await seat()];
    await history(seats[0] as string);
    expect((await retire(seats[0] as string)).status).toBe(204);
    expect(ids(await listAll(url('stations'), staff, 2))).toEqual(seats.slice(1).sort());
    const all = await listAll(url('stations?includeRetired=true'), staff, 2);
    expect(ids(all)).toEqual([...seats].sort());
    expect(all.find((s) => s.id === seats[0])?.retired).toBe(true);
  });
});

describe('rule-10 retiring a seat', () => {
  it('rule-10 keeps the row and its history, clears the group and the layouts, and audits', async () => {
    const group = await makeGroup();
    const station = await seat(branch, { number: 5, group: group.id as string });
    const kept = await seat();
    const items = [at(station, 0), at(kept, 1)];
    await makeLayout({ items });
    await makeLayout({ items });
    const session = await history(station);

    const reply = await retire(station);
    expect(reply.status, reply.text).toBe(204);

    expect(await rowOf('stations', station)).toMatchObject({ retired: true, host_group_id: null });
    expect(await rowOf('sessions', session)).toMatchObject({ station_id: station });
    const layouts = await listAll(url('layouts'));
    expect(layouts).toHaveLength(2);
    for (const layout of layouts) {
      expect((layout.items as Row[]).map((i) => i.stationId)).toEqual([kept]);
    }
    expect(await audits(station, 'station.retired')).toHaveLength(1);
    // The number is free again, because it is unique only among seats that are not retired.
    const reuse = await patchSeat(kept, { version: 1, number: 5 });
    expect(reuse.status, reuse.text).toBe(200);
  });

  it('rule-10 a retired seat cannot be changed or retired again', async () => {
    const station = await seat();
    await history(station);
    await retire(station);
    const row = await rowOf('stations', station);
    const version = row.version as number;
    expect(outcome(await patchSeat(station, { version, name: 'Back' }))).toEqual([
      409,
      'station_retired',
    ]);
    const again = await retire(station, version);
    expect([404, 409]).toContain(again.status);
    expect(await rowOf('stations', station)).toEqual(row);
    expect(await audits(station, 'station.retired')).toHaveLength(1);
  });

  it('rule-10 a retired seat cannot be put back on a layout', async () => {
    const station = await seat();
    await history(station);
    await retire(station);
    const items = [at(station, 1, 1)];
    const created = await call('POST', url('layouts'), { name: 'Ghost', items });
    expect([400, 404, 409, 422], created.text).toContain(created.status);
    const layout = await makeLayout();
    const saved = await call('PATCH', url(`layouts/${layout.id as string}`), { version: 1, items });
    expect([400, 404, 409, 422], saved.text).toContain(saved.status);
  });

  it('rule-10 a seat with a PC answers station_has_pc and nothing changes', async () => {
    const pc = await addPc('PC-3');
    const layout = await makeLayout({ items: [at(pc.stationId, 1, 1)] });
    const before = await rowOf('stations', pc.stationId);
    const count = await auditCount();
    expect(outcome(await retire(pc.stationId, before.version as number))).toEqual([
      409,
      'station_has_pc',
    ]);
    // Also for a seat that has history as well as a PC.
    await history(pc.stationId);
    expect(outcome(await retire(pc.stationId, before.version as number))).toEqual([
      409,
      'station_has_pc',
    ]);
    expect(await rowOf('stations', pc.stationId)).toEqual(before);
    expect(
      await h.query('SELECT device_id FROM hosts WHERE station_id = $1', [pc.stationId]),
    ).toEqual([{ device_id: pc.deviceId }]);
    expect((await listAll(url('layouts')))[0]?.items).toHaveLength(1);
    expect((await rowOf('layouts', layout.id as string)).version).toBe(layout.version);
    expect(await auditCount()).toBe(count);
  });

  it('rule-10 once the PC is gone the seat is retired, and its number goes to a new PC', async () => {
    const pc = await addPc('PC-8');
    await h.query('DELETE FROM hosts WHERE station_id = $1', [pc.stationId]);
    await h.query(`UPDATE devices SET status = 'removed' WHERE id = $1`, [pc.deviceId]);
    const version = (await rowOf('stations', pc.stationId)).version as number;
    const reply = await retire(pc.stationId, version);
    expect(reply.status, reply.text).toBe(204);
    const next = await addPc('PC-8');
    expect(next.stationId).not.toBe(pc.stationId);
    expect((await rowOf('stations', next.stationId)).number).toBe(8);
  });

  it('rule-10 the list names the PC of a seat', async () => {
    const pc = await addPc();
    const items = await listAll(url('stations'));
    expect(items).toMatchObject([{ id: pc.stationId, deviceId: pc.deviceId }]);
  });

  it('rule-11 retiring while the seat is put on a layout leaves no retired seat on it', async () => {
    for (let i = 0; i < 8; i += 1) {
      const station = await seat();
      await history(station);
      const layout = await makeLayout();
      const [saved, retired] = await Promise.all([
        call('PATCH', url(`layouts/${layout.id as string}`), {
          version: 1,
          items: [at(station)],
        }),
        retire(station),
      ]);
      expect(saved.status, saved.text).toBeLessThan(500);
      expect(retired.status, retired.text).toBe(204);
      expect(await h.query('SELECT 1 FROM layout_items WHERE station_id = $1', [station])).toEqual(
        [],
      );
    }
  });

  it('rule-11 retiring while the seat is edited: one of the two is refused', async () => {
    for (let i = 0; i < 8; i += 1) {
      const group = await makeGroup();
      const station = await seat();
      await history(station);
      const [edited, retired] = await Promise.all([
        patchSeat(station, { version: 1, hostGroupId: group.id }),
        retire(station),
      ]);
      expect([edited.status, retired.status]).toContain(409);
      const row = await rowOf('stations', station);
      expect(row.retired === true && row.host_group_id !== null).toBe(false);
    }
  });
});

// ------------------------------------------------------------------ lock switch

describe('rule-10 opening a PC needs devices.manage', () => {
  it.each([{ lockMode: 'lock_off' }, { trialReleaseMinutes: 1 }, { trialReleaseMinutes: 60 }])(
    'rule-10 %o is 403 with hosts.manage alone, also with other changes, and nothing is saved',
    async (change) => {
      const station = await seat();
      const before = await rowOf('stations', station);
      // The second operator holds devices.manage, but only in the other branch.
      const elsewhere = await h.signedInOperator({
        assignments: [
          { permissions: KEYS, branchId: branch },
          { permissions: ['devices.manage'], branchId: other },
        ],
      });
      const count = await auditCount();
      for (const as of [staff, elsewhere]) {
        for (const body of [change, { ...change, name: 'Smuggled' }]) {
          expect(outcome(await patchSeat(station, { version: 1, ...body }, as))).toEqual([
            403,
            'forbidden',
          ]);
        }
      }
      expect(await rowOf('stations', station)).toEqual(before);
      expect(await auditCount()).toBe(count);
      const allowed = await patchSeat(station, { version: 1, ...change }, admin);
      expect(allowed.status, allowed.text).toBe(200);
      expect(allowed.json).toMatchObject(change);
      expect(await audits(station, 'station.updated')).toHaveLength(1);
    },
  );

  it('rule-10 devices.manage without hosts.manage changes no seat', async () => {
    const station = await seat();
    const as = await h.signedInOperator({
      assignments: [{ permissions: ['devices.manage', 'hosts.view'], branchId: branch }],
    });
    expect(outcome(await patchSeat(station, { version: 1, lockMode: 'lock_off' }, as))).toEqual([
      403,
      'forbidden',
    ]);
  });

  it.each(['follow_image', 'lock_on'])(
    'rule-10 going back to %s and ending the trial release need only hosts.manage',
    async (lockMode) => {
      const station = await seat();
      const opened = await patchSeat(
        station,
        { version: 1, lockMode: 'lock_off', trialReleaseMinutes: 30 },
        admin,
      );
      expect(opened.status, opened.text).toBe(200);
      const back = await patchSeat(station, {
        version: opened.json?.version,
        lockMode,
        trialReleaseMinutes: null,
      });
      expect(back.status, back.text).toBe(200);
      expect(back.json).toMatchObject({ lockMode });
      expect(back.json).not.toHaveProperty('trialReleaseMinutes');
    },
  );

  it('rule-10 another branch’s seat through the own path with lock_off is 404, unchanged', async () => {
    const theirs = await seat(other);
    const before = await rowOf('stations', theirs);
    const count = await auditCount();
    for (const body of [{ lockMode: 'lock_off' }, { trialReleaseMinutes: 5 }]) {
      for (const as of [staff, admin]) {
        expect((await patchSeat(theirs, { version: 1, ...body }, as)).status).toBe(404);
      }
    }
    expect(await rowOf('stations', theirs)).toEqual(before);
    expect(await auditCount()).toBe(count);
  });
});

// ------------------------------------------------------------------ layouts

describe('rule-10 layouts', () => {
  it('rule-10 saves positions, replaces them all, and a seat may be on several', async () => {
    const [a, b] = [await seat(), await seat()];
    const reply = await call('POST', url('layouts'), {
      name: 'Ground',
      items: [at(a, 0, 999, 359), at(b, 999, 0, 90)],
    });
    expect(reply.status, reply.text).toBe(201);
    assertContractBody('createLayout', 201, reply.json);
    const second = await makeLayout({ items: [at(a, 3, 4)] });
    const id = reply.json?.id as string;
    const renamed = await call('PATCH', url(`layouts/${id}`), { version: 1, name: 'Upper' });
    expect(renamed.status, renamed.text).toBe(200);
    expect(renamed.json?.items).toHaveLength(2);
    const saved = await call('PATCH', url(`layouts/${id}`), {
      version: renamed.json?.version,
      items: [at(b, 5, 6, 7)],
    });
    expect(saved.status, saved.text).toBe(200);
    assertContractBody('updateLayout', 200, saved.json);
    expect(saved.json).toMatchObject({ name: 'Upper', items: [at(b, 5, 6, 7)] });
    expect(
      await h.query('SELECT station_id, x, y, rotation FROM layout_items WHERE layout_id = $1', [
        id,
      ]),
    ).toEqual([{ station_id: b, x: 5, y: 6, rotation: 7 }]);
    const list = await call('GET', url('layouts'));
    assertContractBody('listLayouts', 200, list.json);
    expect((list.json?.items as Row[]).find((l) => l.id === second.id)?.items).toEqual([
      at(a, 3, 4),
    ]);
    const log = await audits(id);
    expect(log.map((e) => e.action).sort()).toEqual([
      'layout.created',
      'layout.updated',
      'layout.updated',
    ]);
    for (const entry of log) {
      expect(entry).toMatchObject({ actor_id: staff.id, branch_id: branch });
    }
    const updates = log
      .filter((e) => e.action === 'layout.updated')
      .map((e) => JSON.stringify(e.changes));
    expect(updates.filter((c) => c.includes('Upper'))).toHaveLength(1);
    expect(updates.filter((c) => c.includes('itemsChanged'))).toHaveLength(1);
  });

  it('rule-10 a seat of another branch in a position save is 400 and nothing changes', async () => {
    const mine = await seat();
    const foreign = await seat(other);
    const layout = await makeLayout({ items: [at(mine)] });
    const path = url(`layouts/${layout.id as string}`);
    const before = await rowOf('layouts', layout.id as string);
    const count = await auditCount();
    for (const items of [[at(foreign)], [at(mine, 9), at(foreign, 1)]]) {
      const saved = await call('PATCH', path, { version: 1, items });
      expect(saved.status, saved.text).toBe(400);
      const created = await call('POST', url('layouts'), { name: `Bad ${++n}`, items });
      expect(created.status, created.text).toBe(400);
    }
    expect(await rowOf('layouts', layout.id as string)).toEqual(before);
    expect((await listAll(url('layouts'))).map((l) => l.items)).toEqual([[at(mine)]]);
    expect(await auditCount()).toBe(count);
  });

  it('rule-10 refuses an unknown seat and a seat listed twice', async () => {
    const mine = await seat();
    const layout = await makeLayout({ items: [at(mine)] });
    const path = url(`layouts/${layout.id as string}`);
    for (const items of [[at(randomUUID())], [at(mine), at(mine, 1)]]) {
      for (const reply of [
        await call('PATCH', path, { version: 1, items }),
        await call('POST', url('layouts'), { name: `Bad ${++n}`, items }),
      ]) {
        expect([400, 404, 409, 422], reply.text).toContain(reply.status);
      }
    }
    expect((await listAll(url('layouts'))).map((l) => l.items)).toEqual([[at(mine)]]);
  });

  it('rule-10 refuses positions outside the grid', async () => {
    const a = await seat();
    for (const item of [at(a, -1), at(a, 1000), at(a, 0, 1000), at(a, 0, 0, 360), at(a, 1.5)]) {
      const reply = await call('POST', url('layouts'), { name: 'Off', items: [item] });
      expect(reply.status, JSON.stringify(item)).toBe(400);
    }
  });

  it('rule-10 keeps names unique, checks versions, and deletes with an audit', async () => {
    const a = await seat();
    const layout = await makeLayout({ name: 'Main', items: [at(a)] });
    expect(outcome(await call('POST', url('layouts'), { name: 'MAIN' }))).toEqual([
      409,
      'layout_name_taken',
    ]);
    const path = url(`layouts/${layout.id as string}`);
    await call('PATCH', path, { version: 1, name: 'Main 2' });
    expect(outcome(await call('PATCH', path, { version: 1, items: [] }))).toEqual([
      409,
      'stale_version',
    ]);
    expect(outcome(await call('DELETE', `${path}?version=1`))).toEqual([409, 'stale_version']);
    const gone = await call('DELETE', `${path}?version=2`);
    expect(gone.status, gone.text).toBe(204);
    expect(await rowOf('layouts', layout.id as string)).toBeUndefined();
    expect(await rowOf('stations', a)).toBeDefined();
    expect(await audits(layout.id as string, 'layout.deleted')).toMatchObject([
      { actor_id: staff.id, branch_id: branch },
    ]);
  });

  it('rule-11 position saves of one version at once: one wins and its positions are whole', async () => {
    const seats = [await seat(), await seat(), await seat()];
    const layout = await makeLayout();
    const replies = await Promise.all(
      [0, 1, 2, 3].map((x) =>
        call('PATCH', url(`layouts/${layout.id as string}`), {
          version: 1,
          items: seats.map((s) => at(s, x)),
        }),
      ),
    );
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    const items = (await listAll(url('layouts')))[0]?.items as Row[];
    expect(items).toHaveLength(3);
    expect(new Set(items.map((i) => i.x)).size).toBe(1);
  });
});

// ------------------------------------------------------------------ permissions and branches

describe('rule-10 permissions and other branches', () => {
  async function fixtures() {
    const group = await makeGroup();
    const station = await seat();
    const layout = await makeLayout();
    return { group: group.id as string, station, layout: layout.id as string };
  }
  type Ids = Awaited<ReturnType<typeof fixtures>>;

  const reads = (b: string) => ['host-groups', 'stations', 'layouts'].map((p) => url(p, b));
  /** Every write, with a request that would succeed for a holder of the key. */
  const writes = (target: Ids, b: string): [string, string, unknown?][] => [
    ['POST', url('host-groups', b), { name: 'Denied' }],
    ['PATCH', url(`host-groups/${target.group}`, b), { version: 1, name: 'Denied' }],
    ['DELETE', url(`host-groups/${target.group}?version=1`, b)],
    ['PATCH', url(`stations/${target.station}`, b), { version: 1, name: 'Denied' }],
    ['DELETE', url(`stations/${target.station}?version=1`, b)],
    ['POST', url('layouts', b), { name: 'Denied' }],
    ['PATCH', url(`layouts/${target.layout}`, b), { version: 1, name: 'Denied' }],
    ['DELETE', url(`layouts/${target.layout}?version=1`, b)],
  ];
  const snapshot = () =>
    one(
      `SELECT (SELECT json_agg(t ORDER BY id) FROM host_groups t) AS g,
              (SELECT json_agg(t ORDER BY id) FROM stations t) AS s,
              (SELECT json_agg(t ORDER BY id) FROM layouts t) AS l,
              (SELECT count(*) FROM audit_log
                WHERE action ~ '^(host_group|station|layout)\\.') AS a`,
    );

  async function refused(as: SignedIn, list: [string, string, unknown?][], status: number) {
    for (const [method, path, body] of list) {
      const reply = await call(method, path, body, as);
      expect([method, path, reply.status]).toEqual([method, path, status]);
    }
  }

  it('rule-10 hosts.view reads and writes nothing', async () => {
    const target = await fixtures();
    const as = await h.signedInOperator({
      assignments: [{ permissions: ['hosts.view'], branchId: branch }],
    });
    for (const path of reads(branch)) {
      expect((await call('GET', path, undefined, as)).status).toBe(200);
    }
    const before = await snapshot();
    await refused(as, writes(target, branch), 403);
    expect(await snapshot()).toEqual(before);
  });

  it('rule-10 an operator without the keys gets 403 on all eleven', async () => {
    const target = await fixtures();
    const as = await h.signedInOperator({
      assignments: [{ permissions: ['devices.manage', 'customers.view'], branchId: branch }],
    });
    const before = await snapshot();
    await refused(
      as,
      [...reads(branch).map((p): [string, string] => ['GET', p]), ...writes(target, branch)],
      403,
    );
    expect(await snapshot()).toEqual(before);
  });

  it('rule-10 staff of another branch get 404, also through their own branch path', async () => {
    const target = await fixtures();
    const as = await h.signedInOperator({
      assignments: [{ permissions: [...KEYS, 'devices.manage'], branchId: other }],
    });
    const before = await snapshot();
    await refused(
      as,
      [...reads(branch).map((p): [string, string] => ['GET', p]), ...writes(target, branch)],
      404,
    );
    // Their own branch in the path, a record of the first branch behind it.
    await refused(
      as,
      writes(target, other).filter(([method]) => method !== 'POST'),
      404,
    );
    expect(await snapshot()).toEqual(before);
    for (const path of reads(other)) {
      expect((await call('GET', path, undefined, as)).json?.items).toEqual([]);
    }
  });

  it('rule-10 every write on an archived branch is 409 and changes nothing', async () => {
    const target = await fixtures();
    await history(target.station);
    const everywhere = await h.signedInOperator({
      assignments: [{ permissions: [...KEYS, 'devices.manage'] }],
    });
    await h.query(`UPDATE branches SET status = 'archived' WHERE id = $1`, [branch]);
    const before = await snapshot();
    await refused(everywhere, writes(target, branch), 409);
    expect(await snapshot()).toEqual(before);
  });

  it('rule-10 a seat cannot join a group of another branch, or an unknown one (400)', async () => {
    const station = await seat();
    const elsewhere = await h.signedInOperator({
      assignments: [{ permissions: KEYS, branchId: other }],
    });
    const foreign = await makeGroup('Foreign', other, elsewhere);
    const count = await auditCount();
    const reply = await patchSeat(station, { version: 1, hostGroupId: foreign.id });
    expect(reply.status, reply.text).toBe(400);
    const unknown = await patchSeat(station, { version: 1, hostGroupId: randomUUID() });
    expect([400, 404, 409, 422], unknown.text).toContain(unknown.status);
    expect(await rowOf('stations', station)).toMatchObject({ host_group_id: null, version: 1 });
    expect(await auditCount()).toBe(count);
  });
});
