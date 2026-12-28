/**
 * P2-04: the tables of places and PCs (migration 0012) against real PostgreSQL, as the application
 * role: what the database itself refuses, and what the role may do.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { checkSchema } from '../../src/db/schema/compare.js';
import { rowsOf, Sandbox, sqlStateOfFailure } from './sandbox.js';

const UNIQUE = '23505';
const FOREIGN_KEY = '23503';
const CHECK = '23514';
const DENIED = '42501';

let sandbox: Sandbox;
const asApp = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.appUrl(), work);
const run = (sql: string, values: unknown[] = []) =>
  asApp(async (c) => (await c.query(sql, values)).rowCount);
const fails = (sql: string, values: unknown[] = []) => sqlStateOfFailure(run(sql, values));

const branchA = randomUUID();
const branchB = randomUUID();

let macs = 0;
const nextMac = () => `02:00:00:00:00:${(++macs).toString(16).padStart(2, '0')}`;
let numbers = 0;

async function group(branchId: string, name = `zone ${++numbers}`): Promise<string> {
  const id = randomUUID();
  await run('INSERT INTO host_groups (id, branch_id, name) VALUES ($1, $2, $3)', [
    id,
    branchId,
    name,
  ]);
  return id;
}
async function station(branchId: string, number = ++numbers): Promise<string> {
  const id = randomUUID();
  await run('INSERT INTO stations (id, branch_id, number, name) VALUES ($1, $2, $3, $4)', [
    id,
    branchId,
    number,
    `PC-${number}`,
  ]);
  return id;
}
async function device(branchId: string, mac = nextMac()): Promise<string> {
  const id = randomUUID();
  await run('INSERT INTO devices (id, branch_id, mac_address) VALUES ($1, $2, $3)', [
    id,
    branchId,
    mac,
  ]);
  return id;
}
const seat = (stationId: string, branchId: string, deviceId: string) =>
  run('INSERT INTO hosts (station_id, branch_id, device_id) VALUES ($1, $2, $3)', [
    stationId,
    branchId,
    deviceId,
  ]);
const setupKey = (branchId: string, slot: number, keyHash?: string, keyId?: string) => {
  const hash = keyHash ?? createHash('sha256').update(randomBytes(32)).digest('hex');
  const id =
    keyId ?? createHash('sha256').update(Buffer.from(hash, 'hex')).digest('hex').slice(0, 16);
  return run(
    'INSERT INTO setup_keys (id, branch_id, slot, key_hash, key_id) VALUES ($1, $2, $3, $4, $5)',
    [randomUUID(), branchId, slot, hash, id],
  );
};

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  await run(`INSERT INTO branches (id, code, name) VALUES ($1, 'AAA', 'A'), ($2, 'BBB', 'B')`, [
    branchA,
    branchB,
  ]);
});
afterAll(async () => {
  await sandbox.destroy();
});

describe('a row cannot point into another branch', () => {
  it('refuses a station in a group of another branch', async () => {
    const other = await group(branchB);
    const mine = await station(branchA);
    expect(await fails('UPDATE stations SET host_group_id = $1 WHERE id = $2', [other, mine])).toBe(
      FOREIGN_KEY,
    );
  });

  it('refuses a PC on a seat of another branch, from either side', async () => {
    const seatA = await station(branchA);
    const pcB = await device(branchB);
    expect(await sqlStateOfFailure(seat(seatA, branchA, pcB))).toBe(FOREIGN_KEY);
    expect(await sqlStateOfFailure(seat(seatA, branchB, pcB))).toBe(FOREIGN_KEY);
  });

  it('refuses layout items and the default group of another branch', async () => {
    const layout = randomUUID();
    await run(`INSERT INTO layouts (id, branch_id, name) VALUES ($1, $2, 'Floor')`, [
      layout,
      branchA,
    ]);
    const seatB = await station(branchB);
    const item = 'INSERT INTO layout_items (layout_id, station_id, branch_id, x, y) VALUES ';
    for (const branch of [branchA, branchB]) {
      expect(await fails(`${item} ($1, $2, $3, 0, 0)`, [layout, seatB, branch])).toBe(FOREIGN_KEY);
    }
    const groupB = await group(branchB);
    expect(
      await fails(
        'INSERT INTO branch_pc_settings (branch_id, default_host_group_id) VALUES ($1, $2)',
        [branchA, groupB],
      ),
    ).toBe(FOREIGN_KEY);
  });

  it('does not move a row to another branch', async () => {
    const id = await station(branchA);
    expect(await fails('UPDATE stations SET branch_id = $1 WHERE id = $2', [branchB, id])).toBe(
      'CG002',
    );
  });
});

describe('PCs and seats', () => {
  it('has one device per MAC address in the whole installation', async () => {
    const mac = nextMac();
    await device(branchA, mac);
    expect(await sqlStateOfFailure(device(branchB, mac.toUpperCase()))).toBe(UNIQUE);
  });

  it.each(['00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff', '01:00:5e:00:00:01'])(
    'refuses the address %s',
    async (mac) => {
      expect(await sqlStateOfFailure(device(branchA, mac))).toBe(CHECK);
    },
  );

  it('has at most one PC per seat and one seat per PC', async () => {
    const first = await station(branchA);
    const second = await station(branchA);
    const pc = await device(branchA);
    const otherPc = await device(branchA);
    await seat(first, branchA, pc);
    expect(await sqlStateOfFailure(seat(first, branchA, otherPc))).toBe(UNIQUE);
    expect(await sqlStateOfFailure(seat(second, branchA, pc))).toBe(UNIQUE);
  });

  it('moves a PC to another branch only when it is on no seat', async () => {
    const mine = await station(branchA);
    const pc = await device(branchA);
    await seat(mine, branchA, pc);
    const move = 'UPDATE devices SET branch_id = $1 WHERE id = $2';
    expect(await fails(move, [branchB, pc])).toBe(FOREIGN_KEY);
    await run('DELETE FROM hosts WHERE device_id = $1', [pc]);
    expect(await run(move, [branchB, pc])).toBe(1);
  });

  it('never deletes a device and never changes its address', async () => {
    const pc = await device(branchA);
    expect(await fails('DELETE FROM devices WHERE id = $1', [pc])).toBe(DENIED);
    expect(await fails('UPDATE devices SET mac_address = $1 WHERE id = $2', [nextMac(), pc])).toBe(
      'CG002',
    );
  });

  it('keeps station numbers unique in a branch, retired seats aside', async () => {
    const id = await station(branchA, 500);
    await station(branchB, 500);
    expect(await sqlStateOfFailure(station(branchA, 500))).toBe(UNIQUE);
    await run('UPDATE stations SET retired = true WHERE id = $1', [id]);
    await expect(station(branchA, 500)).resolves.toBeTypeOf('string');
  });

  it('refuses to delete a group that a seat or the default uses', async () => {
    const used = await group(branchA);
    const mine = await station(branchA);
    await run('UPDATE stations SET host_group_id = $1 WHERE id = $2', [used, mine]);
    expect(await fails('DELETE FROM host_groups WHERE id = $1', [used])).toBe(FOREIGN_KEY);
    const preferred = await group(branchB);
    await run('INSERT INTO branch_pc_settings (branch_id, default_host_group_id) VALUES ($1, $2)', [
      branchB,
      preferred,
    ]);
    expect(await fails('DELETE FROM host_groups WHERE id = $1', [preferred])).toBe(FOREIGN_KEY);
  });
});

describe('setup keys and PC settings', () => {
  it('has at most two live keys per branch, and a revoked one frees its place', async () => {
    await setupKey(branchA, 1);
    await setupKey(branchA, 2);
    await setupKey(branchB, 1);
    expect(await sqlStateOfFailure(setupKey(branchA, 1))).toBe(UNIQUE);
    expect(await sqlStateOfFailure(setupKey(branchA, 2))).toBe(UNIQUE);
    expect(await sqlStateOfFailure(setupKey(branchA, 3))).toBe(CHECK);
    await run('UPDATE setup_keys SET revoked_at = now() WHERE branch_id = $1 AND slot = 1', [
      branchA,
    ]);
    await expect(setupKey(branchA, 1)).resolves.toBe(1);
  });

  it('keeps a revoked key revoked and a key unchanged', async () => {
    const revoked = 'branch_id = $1 AND revoked_at IS NOT NULL';
    expect(await fails(`UPDATE setup_keys SET revoked_at = NULL WHERE ${revoked}`, [branchA])).toBe(
      'CG003',
    );
    expect(
      await fails('UPDATE setup_keys SET key_hash = $1 WHERE revoked_at IS NULL', ['a'.repeat(64)]),
    ).toBe('CG002');
    expect(await fails('DELETE FROM setup_keys')).toBe(DENIED);
  });

  it('stores only a hash, with the key id that belongs to it', async () => {
    expect(
      await sqlStateOfFailure(setupKey(branchB, 2, 'not-a-hash'.padEnd(64, 'x'), 'x')),
    ).not.toBe(undefined);
    expect(await sqlStateOfFailure(setupKey(branchB, 2, 'b'.repeat(64), '0'.repeat(16)))).toBe(
      CHECK,
    );
  });

  it('defaults to guest sign-in on and 180 s, and takes only a slow hash as the staff code', async () => {
    const branch = randomUUID();
    await run(`INSERT INTO branches (id, code, name) VALUES ($1, 'CCC', 'C')`, [branch]);
    await run('INSERT INTO branch_pc_settings (branch_id) VALUES ($1)', [branch]);
    const rows = await asApp((c) =>
      rowsOf(c, 'SELECT * FROM branch_pc_settings WHERE branch_id = $1', [branch]),
    );
    expect(rows[0]).toMatchObject({
      guest_sign_in_enabled: true,
      offline_timeout_seconds: 180,
      staff_code_hash: null,
    });
    const set = (column: string, value: unknown) =>
      fails(`UPDATE branch_pc_settings SET ${column} = $1 WHERE branch_id = $2`, [value, branch]);
    expect(await set('staff_code_hash', '12345678')).toBe(CHECK);
    expect(await set('offline_timeout_seconds', 59)).toBe(CHECK);
    expect(await set('offline_timeout_seconds', 601)).toBe(CHECK);
  });
});

describe('the audit log and devices', () => {
  const insert = `INSERT INTO audit_log (id, actor_type, actor_id, action, entity_type, entity_id, app, device_id, occurred_at)
    VALUES ($1, $2, $3, 'device.added', 'device', $3, 'client', $4, now())`;

  it('records a PC or a member as the source, and only a PC that exists', async () => {
    const pc = await device(branchA);
    await expect(run(insert, [randomUUID(), 'device', pc, pc])).resolves.toBe(1);
    const otherPc = await device(branchA);
    expect(await fails(insert, [randomUUID(), 'device', otherPc, pc])).toBe(CHECK);
    await expect(run(insert, [randomUUID(), 'customer', randomUUID(), pc])).resolves.toBe(1);
    const unknown = randomUUID();
    expect(await fails(insert, [randomUUID(), 'device', unknown, unknown])).toBe(FOREIGN_KEY);
    expect(await fails(insert, [randomUUID(), 'device', pc, null])).toBe(CHECK);
    expect(await fails(insert, [randomUUID(), 'robot', pc, pc])).toBe(CHECK);
  });

  it('is still append-only', async () => {
    expect(await fails('UPDATE audit_log SET device_id = NULL')).toBe(DENIED);
  });
});

describe('the application role', () => {
  const rights = {
    host_groups: 'DELETE,INSERT,SELECT,UPDATE',
    stations: 'DELETE,INSERT,SELECT,UPDATE',
    devices: 'INSERT,SELECT,UPDATE',
    hosts: 'DELETE,INSERT,SELECT,UPDATE',
    setup_keys: 'INSERT,SELECT,UPDATE',
    layouts: 'DELETE,INSERT,SELECT,UPDATE',
    layout_items: 'DELETE,INSERT,SELECT',
    branch_pc_settings: 'INSERT,SELECT,UPDATE',
  };

  it('has exactly the rights of 03 section 4', async () => {
    const rows = await asApp((c) =>
      rowsOf(
        c,
        `SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS rights
         FROM information_schema.role_table_grants
         WHERE grantee = current_user AND table_name = ANY($1) GROUP BY table_name`,
        [Object.keys(rights)],
      ),
    );
    expect(Object.fromEntries(rows.map((r) => [r.table_name, r.rights]))).toEqual(rights);
  });

  it('matches the Drizzle schema', async () => {
    expect(await asApp((c) => checkSchema(c))).toEqual([]);
  });
});
