import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { checkSchema } from '../../src/db/schema/compare.js';
import { AuditContexts, AuditService } from '../../src/modules/audit/index.js';
import { Database } from '../../src/db/index.js';
import { ApiHarness } from './api-harness.js';
import {
  CHECK,
  DENIED,
  Db,
  FK,
  NOT_NULL,
  UNIQUE,
  argon,
  mac,
  setupKey,
} from './p2-schema-support.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

/**
 * P2-04 acceptance, written from docs/architecture/13-phase-2-tasks.md and ADRs 0023, 0026 and 0027,
 * against the real migrations on a database of its own, with the application role.
 */

let db: Db;
let a: string;
let b: string;

beforeAll(async () => {
  db = await Db.create();
  a = await db.branch();
  b = await db.branch();
});
afterAll(async () => {
  await db.destroy();
});

describe('rule-10 no row of a branch points into another branch', () => {
  it('every foreign key between two tables of a branch carries the branch', async () => {
    const rows = await db.super((c) =>
      rowsOf(
        c,
        `SELECT f.conrelid::regclass::text AS "table", f.confrelid::regclass::text AS target,
           (SELECT count(*) FROM unnest(f.conkey, f.confkey) AS k(own, other)
             JOIN pg_attribute o ON o.attrelid = f.conrelid AND o.attnum = k.own
             JOIN pg_attribute t ON t.attrelid = f.confrelid AND t.attnum = k.other
             WHERE o.attname = 'branch_id' AND t.attname = 'branch_id') AS branch_pairs
         FROM pg_constraint f
         WHERE f.contype = 'f' AND f.connamespace = 'public'::regnamespace
           AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = f.conrelid AND attname = 'branch_id')
           AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = f.confrelid AND attname = 'branch_id')`,
      ),
    );
    const without = rows
      .filter((r) => Number(r.branch_pairs) === 0)
      .map((r) => `${r.table as string} -> ${r.target as string}`);
    expect(rows.length).toBeGreaterThan(8);
    // The audit log names the branch of the entity, which need not be the branch of the PC it came from.
    expect(without).toEqual(['audit_log -> devices']);
  });

  it('refuses a seat in another branch’s group, on insert and on update', async () => {
    const group = await db.hostGroup(b);
    expect(await db.tryInsert('stations', db.stationRow(a, { host_group_id: group }))).toBe(FK);
    const own = await db.station(a);
    expect(
      await db.state('UPDATE stations SET host_group_id = $2 WHERE id = $1', [own, group]),
    ).toBe(FK);
  });

  it('refuses a PC on a seat of another branch, whichever branch the row claims', async () => {
    const station = await db.station(a);
    const device = await db.device(b);
    for (const branch_id of [a, b]) {
      expect(
        await db.tryInsert('hosts', { station_id: station, device_id: device, branch_id }),
      ).toBe(FK);
    }
  });

  it('refuses replacing the PC of a seat with a PC of another branch', async () => {
    const station = await db.station(a);
    await db.insert('hosts', { station_id: station, device_id: await db.device(a), branch_id: a });
    expect(
      await db.state('UPDATE hosts SET device_id = $2 WHERE station_id = $1', [
        station,
        await db.device(b),
      ]),
    ).toBe(FK);
  });

  it('refuses a layout item for a seat or a layout of another branch', async () => {
    const layout = await db.layout(a);
    const foreignStation = await db.station(b);
    const item = { x: 1, y: 1 };
    for (const branch_id of [a, b]) {
      expect(
        await db.tryInsert('layout_items', {
          ...item,
          layout_id: layout,
          station_id: foreignStation,
          branch_id,
        }),
      ).toBe(FK);
    }
  });

  it('refuses another branch’s group as the default group for new PCs', async () => {
    const branch = await db.branch();
    expect(
      await db.tryInsert('branch_pc_settings', {
        branch_id: branch,
        default_host_group_id: await db.hostGroup(a),
      }),
    ).toBe(FK);
  });

  it('does not let a row that others point at move to another branch', async () => {
    const group = await db.hostGroup(a);
    const station = await db.station(a);
    const layout = await db.layout(a);
    for (const [table, id] of [
      ['host_groups', group],
      ['stations', station],
      ['layouts', layout],
    ]) {
      expect(
        await db.state(`UPDATE ${table} SET branch_id = $2 WHERE id = $1`, [id, b]),
      ).toBeDefined();
    }
  });

  it('a PC changes branch only while it has no seat (removed, then added again)', async () => {
    const station = await db.station(a);
    const device = await db.device(a);
    await db.insert('hosts', { station_id: station, device_id: device, branch_id: a });
    const move = () => db.state('UPDATE devices SET branch_id = $2 WHERE id = $1', [device, b]);
    expect(await move()).toBe(FK);
    await db.rows('DELETE FROM hosts WHERE station_id = $1', [station]);
    expect(await move()).toBeUndefined();
  });
});

describe('rule-11 one PC per MAC address and one PC per seat', () => {
  it('knows a MAC address once in the installation, however it is written and in any branch', async () => {
    await db.insert('devices', {
      id: randomUUID(),
      branch_id: a,
      mac_address: '0a:1b:2c:3d:4e:5f',
    });
    for (const [branch_id, written] of [
      [a, '0a:1b:2c:3d:4e:5f'],
      [b, '0a:1b:2c:3d:4e:5f'],
      [b, '0A-1B-2C-3D-4E-5F'],
    ]) {
      expect(
        await db.tryInsert('devices', { id: randomUUID(), branch_id, mac_address: written }),
      ).toBe(UNIQUE);
    }
  });

  it('keeps a blocked or removed address, so it cannot be added again', async () => {
    for (const status of ['blocked', 'removed']) {
      const address = mac();
      await db.device(a, { mac_address: address, status });
      expect(
        await db.tryInsert('devices', { id: randomUUID(), branch_id: a, mac_address: address }),
      ).toBe(UNIQUE);
    }
  });

  it('adds a MAC once when ten hellos of it arrive at the same time', async () => {
    const address = mac();
    const outcomes = await Promise.all(
      Array.from({ length: 10 }, () =>
        db.tryInsert('devices', { id: randomUUID(), branch_id: a, mac_address: address }),
      ),
    );
    expect(outcomes.filter((o) => o === undefined)).toHaveLength(1);
    expect(outcomes.filter((o) => o === UNIQUE)).toHaveLength(9);
  });

  it.each(['00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff', '01:00:5e:00:00:01', '33:33:00:00:00:01'])(
    'refuses the all-zero, broadcast or multicast address %s',
    async (address) => {
      expect(
        await db.tryInsert('devices', { id: randomUUID(), branch_id: a, mac_address: address }),
      ).toBe(CHECK);
    },
  );

  it('knows only active, blocked and removed PCs, and a new one is active', async () => {
    const id = await db.device(a);
    expect((await db.rows('SELECT status FROM devices WHERE id = $1', [id]))[0]).toEqual({
      status: 'active',
    });
    expect(await db.state(`UPDATE devices SET status = 'pending' WHERE id = $1`, [id])).toBe(CHECK);
  });

  it('allows at most one PC on a seat and one seat for a PC', async () => {
    const [first, second] = [await db.station(a), await db.station(a)];
    const device = await db.device(a);
    await db.insert('hosts', { station_id: first, device_id: device, branch_id: a });
    expect(
      await db.tryInsert('hosts', {
        station_id: first,
        device_id: await db.device(a),
        branch_id: a,
      }),
    ).toBe(UNIQUE);
    expect(
      await db.tryInsert('hosts', { station_id: second, device_id: device, branch_id: a }),
    ).toBe(UNIQUE);
  });

  it('gives a number once per branch; another branch and a retired seat do not count', async () => {
    const first = await db.station(a, { number: 500 });
    expect(await db.tryInsert('stations', db.stationRow(a, { number: 500 }))).toBe(UNIQUE);
    expect(await db.tryInsert('stations', db.stationRow(b, { number: 500 }))).toBeUndefined();
    await db.rows('UPDATE stations SET retired = true WHERE id = $1', [first]);
    expect(await db.tryInsert('stations', db.stationRow(a, { number: 500 }))).toBeUndefined();
    expect(await db.state('UPDATE stations SET retired = false WHERE id = $1', [first])).toBe(
      UNIQUE,
    );
  });

  it.each([0, 10000])('refuses station number %i (the contract is 1 to 9999)', async (number) => {
    expect(await db.tryInsert('stations', db.stationRow(a, { number }))).toBe(CHECK);
  });
});

describe('setup keys are stored only as hashes, at most two live per branch', () => {
  const row = (branch: string, slot: number, key = setupKey()) => ({
    id: randomUUID(),
    branch_id: branch,
    slot,
    key_hash: key.hash,
    key_id: key.keyId,
  });

  it('takes SHA-256 of the key and the key id of ADR 0027', async () => {
    expect(await db.tryInsert('setup_keys', row(await db.branch(), 1))).toBeUndefined();
  });

  it('has no column for the key itself and refuses it where the hash belongs', async () => {
    const columns = await db.rows(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'setup_keys' ORDER BY 1`,
    );
    expect(columns.map((c) => c.column_name)).toEqual([
      'branch_id',
      'created_at',
      'id',
      'key_hash',
      'key_id',
      'revoked_at',
      'slot',
    ]);
    const branch = await db.branch();
    const key = setupKey();
    for (const column of ['key_hash', 'key_id']) {
      expect(await db.tryInsert('setup_keys', { ...row(branch, 1, key), [column]: key.text })).toBe(
        CHECK,
      );
    }
  });

  it('refuses a third live key, whatever slot it asks for', async () => {
    const branch = await db.branch();
    await db.insert('setup_keys', row(branch, 1));
    await db.insert('setup_keys', row(branch, 2));
    expect(await db.tryInsert('setup_keys', row(branch, 1))).toBe(UNIQUE);
    expect(await db.tryInsert('setup_keys', row(branch, 2))).toBe(UNIQUE);
    expect(await db.tryInsert('setup_keys', row(branch, 3))).toBe(CHECK);
    expect(await db.tryInsert('setup_keys', { ...row(branch, 1), slot: null })).toBe(NOT_NULL);
  });

  it('keeps two at most when twelve are made at the same time', async () => {
    const branch = await db.branch();
    const outcomes = await Promise.all(
      Array.from({ length: 12 }, (_, i) => db.tryInsert('setup_keys', row(branch, 1 + (i % 2)))),
    );
    expect(outcomes.filter((o) => o === undefined)).toHaveLength(2);
  });

  it('frees a place when a key is revoked, and a revoked key stays revoked and unchanged', async () => {
    const branch = await db.branch();
    const first = row(branch, 1);
    await db.insert('setup_keys', first);
    await db.insert('setup_keys', row(branch, 2));
    await db.rows('UPDATE setup_keys SET revoked_at = now() WHERE id = $1', [first.id]);
    expect(await db.tryInsert('setup_keys', row(branch, 1))).toBeUndefined();
    for (const change of [
      'revoked_at = NULL',
      `revoked_at = now() + interval '1 day'`,
      'slot = 2',
    ]) {
      expect(
        await db.state(`UPDATE setup_keys SET ${change} WHERE id = $1`, [first.id]),
      ).toBeDefined();
    }
    expect(await db.state('DELETE FROM setup_keys WHERE id = $1', [first.id])).toBe(DENIED);
  });

  it('cannot turn a live key into another key or give it to another branch', async () => {
    const branch = await db.branch();
    const live = row(branch, 1);
    await db.insert('setup_keys', live);
    const other = setupKey();
    expect(
      await db.state('UPDATE setup_keys SET key_hash = $2, key_id = $3 WHERE id = $1', [
        live.id,
        other.hash,
        other.keyId,
      ]),
    ).toBeDefined();
    expect(
      await db.state('UPDATE setup_keys SET branch_id = $2 WHERE id = $1', [live.id, b]),
    ).toBeDefined();
  });
});

describe('branch PC settings', () => {
  it('defaults to guests allowed, 180 s and no staff code', async () => {
    const branch = await db.branch();
    await db.insert('branch_pc_settings', { branch_id: branch });
    const [row] = await db.rows('SELECT * FROM branch_pc_settings WHERE branch_id = $1', [branch]);
    expect(row).toMatchObject({
      guest_sign_in_enabled: true,
      offline_timeout_seconds: 180,
      staff_code_hash: null,
      default_host_group_id: null,
      version: 1,
    });
  });

  it('accepts 60 to 600 seconds and only a slow hash as the staff code', async () => {
    const branch = await db.branch();
    await db.insert('branch_pc_settings', { branch_id: branch });
    const set = (column: string, value: unknown) =>
      db.state(`UPDATE branch_pc_settings SET ${column} = $2 WHERE branch_id = $1`, [
        branch,
        value,
      ]);
    expect(await set('offline_timeout_seconds', 59)).toBe(CHECK);
    expect(await set('offline_timeout_seconds', 601)).toBe(CHECK);
    expect(await set('offline_timeout_seconds', 60)).toBeUndefined();
    expect(await set('offline_timeout_seconds', 600)).toBeUndefined();
    expect(await set('staff_code_hash', 'letmein123')).toBe(CHECK);
    expect(await set('staff_code_hash', argon)).toBeUndefined();
  });

  it('holds one row per branch', async () => {
    const branch = await db.branch();
    await db.insert('branch_pc_settings', { branch_id: branch });
    expect(await db.tryInsert('branch_pc_settings', { branch_id: branch })).toBe(UNIQUE);
  });
});

describe('history of a seat and a group in use', () => {
  it('refuses deleting a group that a seat or the default setting uses', async () => {
    const branch = await db.branch();
    const used = await db.hostGroup(branch);
    await db.station(branch, { host_group_id: used });
    const standard = await db.hostGroup(branch);
    await db.insert('branch_pc_settings', { branch_id: branch, default_host_group_id: standard });
    for (const id of [used, standard]) {
      expect(await db.state('DELETE FROM host_groups WHERE id = $1', [id])).toBe(FK);
    }
  });

  it('refuses deleting a seat with a PC or a session, so it can only be retired', async () => {
    const withPc = await db.station(a);
    await db.insert('hosts', { station_id: withPc, device_id: await db.device(a), branch_id: a });
    const withSession = await db.station(a);
    await db.end(await db.session(a, withSession, await db.member(a)));
    for (const id of [withPc, withSession]) {
      expect(await db.state('DELETE FROM stations WHERE id = $1', [id])).toBe(FK);
    }
  });
});

describe('rule-10 the application role has no more rights than it needs', () => {
  // S, I, U, D. Nothing else: no TRUNCATE, REFERENCES, TRIGGER or MAINTAIN.
  const expected: Record<string, string> = {
    host_groups: 'SIUD',
    stations: 'SIUD',
    hosts: 'SIUD',
    layouts: 'SIUD',
    layout_items: 'SID',
    devices: 'SIU',
    setup_keys: 'SIU',
    branch_pc_settings: 'SIU',
    customers: 'SIU',
    sessions: 'SIU',
    host_commands: 'SIU',
    session_events: 'SI',
  };
  const all = [
    'SELECT',
    'INSERT',
    'UPDATE',
    'DELETE',
    'TRUNCATE',
    'REFERENCES',
    'TRIGGER',
    'MAINTAIN',
  ];

  it.each(Object.entries(expected))('%s: %s', async (table, letters) => {
    const held: string[] = [];
    for (const privilege of all) {
      const [row] = await db.rows('SELECT has_table_privilege($1, $2) AS ok', [table, privilege]);
      if (row?.ok === true) held.push(privilege[0] as string);
    }
    expect(held.join('')).toBe(letters);
  });

  it('gives PUBLIC nothing on the new tables and does not own them', async () => {
    const rows = await db.super((c) =>
      rowsOf(
        c,
        `SELECT c.relname, pg_get_userbyid(c.relowner) AS owner,
           EXISTS (SELECT 1 FROM aclexplode(c.relacl) x WHERE x.grantee = 0) AS public
         FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1)`,
        [Object.keys(expected)],
      ),
    );
    expect(rows).toHaveLength(Object.keys(expected).length);
    for (const row of rows) {
      expect(row.public, row.relname as string).toBe(false);
      expect(row.owner, row.relname as string).not.toBe(db.sandbox.appRole);
    }
  });
});

describe('rule-10 the audit log and PCs', () => {
  const entry = (more: Record<string, unknown>) => ({
    id: randomUUID(),
    actor_type: 'device',
    actor_id: randomUUID(),
    action: 'station.added',
    entity_type: 'station',
    entity_id: randomUUID(),
    app: 'client',
    occurred_at: new Date(),
    ...more,
  });

  it('refuses a device id that is no device', async () => {
    const id = randomUUID();
    expect(await db.tryInsert('audit_log', entry({ actor_id: id, device_id: id }))).toBe(FK);
  });

  it('records a PC as the source, and names it', async () => {
    const device = await db.device(a);
    expect(
      await db.tryInsert('audit_log', entry({ actor_id: device, device_id: device })),
    ).toBeUndefined();
    expect(await db.tryInsert('audit_log', entry({ device_id: null }))).toBe(CHECK);
  });

  it('records a member as the source, at a PC', async () => {
    const member = await db.member(a);
    expect(
      await db.tryInsert(
        'audit_log',
        entry({ actor_type: 'customer', actor_id: member, device_id: await db.device(a) }),
      ),
    ).toBeUndefined();
  });

  it('stays append-only for those rows', async () => {
    const device = await db.device(a);
    await db.insert('audit_log', entry({ actor_id: device, device_id: device }));
    expect(await db.state(`UPDATE audit_log SET device_id = NULL`)).toBe(DENIED);
    expect(
      await db.migrator((c) => sqlStateOfFailure(c.query('DELETE FROM audit_log'))),
    ).toBeDefined();
  });

  it('is written for a PC and for a member by the audit service of the server', async () => {
    const harness = await ApiHarness.start();
    try {
      const audit = harness.app.get(AuditService);
      audit.registry.register({ action: 'probe.acted', entityType: 'probe', fields: {} });
      const branch = await harness.createBranch();
      const [device] = await harness.query(
        `INSERT INTO devices (id, branch_id, mac_address) VALUES (uuidv7(), $1, $2) RETURNING id`,
        [branch, mac()],
      );
      const deviceId = device?.id as string;
      const memberId = randomUUID();
      for (const principal of [
        { actorType: 'device' as const, actorId: deviceId },
        { actorType: 'customer' as const, actorId: memberId },
      ]) {
        const context = AuditContexts.forPrincipal({ ...principal, app: 'client', deviceId });
        await harness.app.get(Database).withTransaction({ isolation: 'read committed' }, (tx) =>
          audit.record(tx, context, {
            action: 'probe.acted',
            entity: { type: 'probe', id: randomUUID() },
            branchId: branch,
          }),
        );
      }
      const rows = await harness.query(
        `SELECT actor_type, actor_id, device_id, app FROM audit_log
         WHERE action = 'probe.acted' ORDER BY actor_type`,
      );
      expect(rows).toEqual([
        { actor_type: 'customer', actor_id: memberId, device_id: deviceId, app: 'client' },
        { actor_type: 'device', actor_id: deviceId, device_id: deviceId, app: 'client' },
      ]);
    } finally {
      await harness.close();
    }
  });
});

describe('rule-11 migrating a club that already has data, and the schema check', () => {
  it('upgrades a Phase 1 database and keeps its audit and sign-in rows', async () => {
    const dir = defaultMigrationsDir();
    const files = Object.fromEntries(
      readdirSync(dir)
        .filter((name) => name.endsWith('.sql'))
        .map((name) => [name, readFileSync(path.join(dir, name), 'utf8')]),
    );
    const sandbox = await Sandbox.create();
    try {
      await sandbox.migrate(
        await sandbox.migrationsDir(
          Object.fromEntries(Object.entries(files).filter(([name]) => name < '0012')),
        ),
      );
      await sandbox.as(sandbox.appUrl(), async (c) => {
        for (const actor of ['operator', 'customer', 'system']) {
          await c.query(
            `INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, app, occurred_at)
             VALUES (uuidv7(), $1, 'old.entry', 'branch', uuidv7(), 'server', now())`,
            [actor],
          );
        }
        for (const kind of ['login', 'password_change']) {
          await c.query(
            `INSERT INTO login_attempts (kind, identifier_hash, ip, succeeded, attempted_at)
             VALUES ($1, repeat('a', 64), '10.0.0.1', false, now())`,
            [kind],
          );
        }
      });
      const result = await sandbox.migrate(await sandbox.migrationsDir(files));
      expect(result.applied).toEqual([
        '0012_places_and_pcs.sql',
        '0013_members_and_sessions.sql',
        '0014_password_reset_end_reason.sql',
        '0015_live_map_signals.sql',
      ]);
      await sandbox.as(sandbox.superUrl(), async (c) => {
        const [row] = await rowsOf(
          c,
          `SELECT (SELECT count(*)::int FROM audit_log) AS audit,
                  (SELECT count(*)::int FROM login_attempts) AS attempts`,
        );
        expect(row).toEqual({ audit: 3, attempts: 2 });
      });
    } finally {
      await sandbox.destroy();
    }
  });

  it('passes the schema check behind db:check', async () => {
    expect(await db.app((c) => checkSchema(c))).toEqual([]);
  });

  it('keeps every new time in UTC (timestamptz), so a clock change in the zone moves nothing', async () => {
    const rows = await db.rows(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND data_type = 'timestamp without time zone'`,
    );
    expect(rows).toEqual([]);
  });
});

describe('03 database schema matches the migrations', () => {
  const doc = readFileSync(
    new URL('../../../../docs/architecture/03-database-schema.md', import.meta.url),
    'utf8',
  );
  const types: Record<string, string> = {
    int: 'integer',
    bool: 'boolean',
    timestamptz: 'timestamp with time zone',
  };

  /** The entities with columns in the diagram of one section. */
  function documented(heading: string): [string, string[]][] {
    const section = doc.split(/^## /m).find((s) => s.startsWith(heading)) as string;
    const diagram = /```mermaid\r?\n([\s\S]*?)```/.exec(section)?.[1] as string;
    return [...diagram.matchAll(/^ {2}(\w+) \{\r?\n([\s\S]*?)^ {2}\}/gm)].map((m) => [
      m[1] as string,
      (m[2] as string)
        .trim()
        .split(/\r?\n/)
        .map((line) => {
          const [type, name] = line.trim().split(/\s+/) as [string, string];
          return `${name}:${types[type] ?? type}`;
        })
        .sort(),
    ]);
  }

  async function actual(table: string): Promise<string[]> {
    const rows = await db.rows(
      `SELECT column_name, CASE data_type WHEN 'character' THEN 'char' ELSE data_type END AS type
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
      [table],
    );
    return rows.map((r) => `${r.column_name as string}:${r.type as string}`).sort();
  }

  it('section 4 lists every column of every Phase 2 table, with its type', async () => {
    const entities = documented('4. Places');
    expect(entities.map(([name]) => name).sort()).toEqual(
      [
        'branch_pc_settings',
        'customers',
        'devices',
        'host_commands',
        'host_groups',
        'hosts',
        'layout_items',
        'layouts',
        'session_events',
        'sessions',
        'setup_keys',
        'stations',
      ].sort(),
    );
    for (const [table, columns] of entities) {
      expect(columns, table).toEqual(await actual(table));
    }
  });

  it.each(['login_attempts', 'audit_log'])(
    'section 3 lists the columns of %s, which these migrations touch',
    async (table) => {
      const columns = documented('3. Foundation').find(([name]) => name === table)?.[1];
      expect(columns).toEqual(await actual(table));
    },
  );
});
