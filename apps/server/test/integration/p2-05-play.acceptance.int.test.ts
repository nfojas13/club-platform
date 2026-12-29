import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { DatabaseStartupError } from '../../src/db/errors.js';
import { loadMigrationFiles } from '../../src/db/migrations/files.js';
import { assertReadyForService } from '../../src/db/startup-check.js';
import { ApiHarness, PASSWORD } from './api-harness.js';
import { CHECK, DENIED, Db, FK, NOT_NULL, UNIQUE, argon, mac } from './p2-schema-support.js';
import { sqlStateOfFailure } from './sandbox.js';

/**
 * P2-05 acceptance, written from docs/architecture/13-phase-2-tasks.md, ADRs 0024 and 0027 and the
 * Phase 2 contract (the value lists), against the real migrations with the application role.
 */

const schema = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../../packages/contracts/schemas/${name}.schema.json`, import.meta.url),
      'utf8',
    ),
  ) as { $defs: Record<string, { enum?: string[] }> };
const play = schema('play');
const values = (name: string) => play.$defs[name]?.enum as string[];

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

describe('rule-10 members and guests', () => {
  it('takes a user name once, ignoring case and branch', async () => {
    await db.member(a, { username: 'Juan.Cruz' });
    for (const [branch, username] of [
      [a, 'juan.cruz'],
      [b, 'JUAN.CRUZ'],
    ] as const) {
      expect(await db.tryInsert('customers', db.memberRow(branch, { username }))).toBe(UNIQUE);
    }
  });

  it('adds a name once when the same create is submitted eight times at once', async () => {
    const outcomes = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        db.tryInsert('customers', db.memberRow(a, { username: i % 2 ? 'double' : 'DOUBLE' })),
      ),
    );
    expect(outcomes.filter((o) => o === undefined)).toHaveLength(1);
  });

  it('allows many guests, who have no name to sign in with', async () => {
    const guest = () => ({
      id: randomUUID(),
      home_branch_id: a,
      kind: 'guest',
      display_name: 'Guest',
    });
    expect(await db.tryInsert('customers', guest())).toBeUndefined();
    expect(await db.tryInsert('customers', guest())).toBeUndefined();
  });

  it('starts active, version 1, and keeps the consent time and home branch', async () => {
    const consent = new Date('2026-12-28T04:00:00.000Z');
    const id = await db.member(b, { consent_at: consent, must_change_password: true });
    const [row] = await db.rows('SELECT * FROM customers WHERE id = $1', [id]);
    expect(row).toMatchObject({
      status: 'active',
      version: 1,
      home_branch_id: b,
      must_change_password: true,
      consent_at: consent,
    });
  });

  it.each([
    ['another kind', { kind: 'staff' }],
    ['another status', { status: 'deleted' }],
    ['a member without a user name', { username: null }],
    ['a member without a password', { password_hash: null }],
    ['a member without recorded consent', { consent_at: null }],
    ['a password that is not an Argon2id hash', { password_hash: 'correct horse' }],
    ['a user name outside the contract', { username: 'a b' }],
    ['a two-letter user name', { username: 'ab' }],
  ])('refuses %s', async (_, change) => {
    expect(await db.tryInsert('customers', db.memberRow(a, change))).toBe(CHECK);
  });

  it('needs a home branch that exists', async () => {
    expect(await db.tryInsert('customers', db.memberRow(randomUUID()))).toBe(FK);
  });

  it('is never deleted by the server', async () => {
    const id = await db.member(a);
    expect(await db.state('DELETE FROM customers WHERE id = $1', [id])).toBe(DENIED);
  });
});

describe('rule-11 one session that has not ended per customer and per seat', () => {
  const open = values('SessionStatus').filter((s) => s !== 'ended');
  const extra = (status: string) =>
    status === 'pending' ? { status, pending_since: new Date() } : { status };

  it('takes its states from the contract', () => {
    expect(open).toEqual(['suspended', 'active', 'pending']);
  });

  it.each(open)('a %s session blocks a second one for the customer and for the seat', async (s) => {
    const customer = await db.member(a);
    const station = await db.station(a);
    await db.insert('sessions', db.sessionRow(a, station, customer, extra(s)));
    expect(await db.tryInsert('sessions', db.sessionRow(a, await db.station(a), customer))).toBe(
      UNIQUE,
    );
    expect(await db.tryInsert('sessions', db.sessionRow(a, station, await db.member(a)))).toBe(
      UNIQUE,
    );
    // Also from another branch: a member is one person in the whole club.
    expect(await db.tryInsert('sessions', db.sessionRow(b, await db.station(b), customer))).toBe(
      UNIQUE,
    );
  });

  it('frees both after the session ends', async () => {
    const customer = await db.member(a);
    const station = await db.station(a);
    await db.end(await db.session(a, station, customer));
    expect(await db.tryInsert('sessions', db.sessionRow(a, station, customer))).toBeUndefined();
  });

  it('starts one session when the same sign-in arrives eight times at once', async () => {
    const customer = await db.member(a);
    const station = await db.station(a);
    const outcomes = await Promise.all(
      Array.from({ length: 8 }, () =>
        db.tryInsert('sessions', db.sessionRow(a, station, customer)),
      ),
    );
    expect(outcomes.filter((o) => o === undefined)).toHaveLength(1);
    expect(outcomes.filter((o) => o === UNIQUE)).toHaveLength(7);
  });

  it('starts one when one member signs in at eight seats at once', async () => {
    const customer = await db.member(a);
    const stations = await Promise.all(Array.from({ length: 8 }, () => db.station(a)));
    const outcomes = await Promise.all(
      stations.map((s) => db.tryInsert('sessions', db.sessionRow(a, s, customer))),
    );
    expect(outcomes.filter((o) => o === undefined)).toHaveLength(1);
  });

  it('lets a member of one branch play in another', async () => {
    expect(
      await db.tryInsert('sessions', db.sessionRow(b, await db.station(b), await db.member(a))),
    ).toBeUndefined();
  });

  it('refuses a seat of another branch', async () => {
    expect(
      await db.tryInsert('sessions', db.sessionRow(a, await db.station(b), await db.member(a))),
    ).toBe(FK);
  });
});

describe('rule-11 a session tells a reboot from a lost connection', () => {
  it('stores the boot id of the PC and keeps it while pending', async () => {
    const row = db.sessionRow(a, await db.station(a), await db.member(a));
    await db.insert('sessions', row);
    await db.rows(`UPDATE sessions SET status = 'pending', pending_since = now() WHERE id = $1`, [
      row.id,
    ]);
    const [found] = await db.rows('SELECT boot_id FROM sessions WHERE id = $1', [row.id]);
    expect(found).toEqual({ boot_id: row.boot_id });
  });

  it('cannot be stored without a boot id', async () => {
    const row = db.sessionRow(a, await db.station(a), await db.member(a), { boot_id: null });
    expect(await db.tryInsert('sessions', row)).toBe(NOT_NULL);
  });

  it.each(values('SessionEndReason'))('can end with the reason %s', async (reason) => {
    const id = await db.session(a, await db.station(a), await db.member(a));
    await db.end(id, reason);
    const [row] = await db.rows('SELECT status, end_reason FROM sessions WHERE id = $1', [id]);
    expect(row).toEqual({ status: 'ended', end_reason: reason });
  });

  it('has a consistent end: reason and time with the state, never before the start', async () => {
    const id = await db.session(a, await db.station(a), await db.member(a));
    const set = (sql: string) => db.state(`UPDATE sessions SET ${sql} WHERE id = $1`, [id]);
    expect(await set(`status = 'ended'`)).toBe(CHECK);
    expect(await set(`status = 'ended', ended_at = now()`)).toBe(CHECK);
    expect(await set(`end_reason = 'signed_out'`)).toBe(CHECK);
    expect(await set(`status = 'pending'`)).toBe(CHECK);
    expect(await set(`status = 'ended', ended_at = now(), end_reason = 'bored'`)).toBe(CHECK);
    expect(
      await set(
        `status = 'ended', ended_at = started_at - interval '1 second', end_reason = 'signed_out'`,
      ),
    ).toBe(CHECK);
  });

  it('never changes once ended, so a late report cannot reopen or rewrite it', async () => {
    const id = await db.session(a, await db.station(a), await db.member(a));
    await db.end(id);
    for (const change of [
      `status = 'active', ended_at = NULL, end_reason = NULL`,
      `ended_at = ended_at + interval '1 hour'`,
      `end_reason = 'connection_lost'`,
      `version = version + 1`,
    ]) {
      expect(await db.state(`UPDATE sessions SET ${change} WHERE id = $1`, [id])).toBeDefined();
    }
    expect(await db.state('DELETE FROM sessions WHERE id = $1', [id])).toBe(DENIED);
  });

  it('keeps who, where and since when of a running session', async () => {
    const id = await db.session(a, await db.station(a), await db.member(a));
    for (const [column, value] of [
      ['customer_id', await db.member(a)],
      ['branch_id', b],
      ['started_at', new Date('2020-01-01T00:00:00Z')],
    ] as const) {
      expect(
        await db.state(`UPDATE sessions SET ${column} = $2 WHERE id = $1`, [id, value]),
      ).toBeDefined();
    }
  });

  it('names the operator exactly when staff started it', async () => {
    const operator = await db.operator();
    const row = async (more: Record<string, unknown>) =>
      db.tryInsert('sessions', db.sessionRow(a, await db.station(a), await db.member(a), more));
    expect(await row({ started_by: 'operator', started_by_operator_id: operator })).toBeUndefined();
    expect(await row({ started_by: 'operator' })).toBe(CHECK);
    expect(await row({ started_by: 'pc', started_by_operator_id: operator })).toBe(CHECK);
  });
});

async function event(more: Record<string, unknown> = {}) {
  const station = await db.station(a);
  const sessionId = await db.session(a, station, await db.member(a));
  return {
    id: randomUUID(),
    session_id: sessionId,
    branch_id: a,
    type: 'started',
    station_id: station,
    ...more,
  };
}

describe('rule-10 session events are append-only, like the audit log', () => {
  const changes = [
    `UPDATE session_events SET type = 'moved'`,
    'DELETE FROM session_events',
    'TRUNCATE session_events',
  ];

  it.each(changes)('the application role is refused: %s', async (sql) => {
    await db.insert('session_events', await event());
    expect(await db.state(sql)).toBe(DENIED);
  });

  it.each(changes)('the table owner and a replica-mode superuser too: %s', async (sql) => {
    await db.insert('session_events', await event());
    expect(await db.migrator((c) => sqlStateOfFailure(c.query(sql)))).toBeDefined();
    const inReplica = await db.super(async (c) => {
      await c.query(`SET session_replication_role = 'replica'`);
      return sqlStateOfFailure(c.query(sql));
    });
    expect(inReplica).toBeDefined();
  });

  it('cannot be rewritten by an upsert', async () => {
    const row = await event();
    await db.insert('session_events', row);
    const [sql, params] = db.insertSql('session_events', row);
    expect(await db.state(`${sql} ON CONFLICT (id) DO UPDATE SET type = 'moved'`, params)).toBe(
      DENIED,
    );
  });

  it('records a start and an end once, however often a job or a button retries', async () => {
    const started = await event();
    await db.insert('session_events', started);
    expect(await db.tryInsert('session_events', { ...started, id: randomUUID() })).toBe(UNIQUE);
    const ended = { ...started, type: 'ended', end_reason: 'signed_out' };
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () =>
        db.tryInsert('session_events', { ...ended, id: randomUUID() }),
      ),
    );
    expect(outcomes.filter((o) => o === undefined)).toHaveLength(1);
  });

  it('records every pending and resume', async () => {
    const row = await event({ type: 'pending' });
    for (const type of ['pending', 'resumed', 'pending', 'resumed']) {
      expect(
        await db.tryInsert('session_events', { ...row, id: randomUUID(), type }),
      ).toBeUndefined();
    }
  });

  it('refuses an event for another branch’s session or seat', async () => {
    const row = await event();
    expect(await db.tryInsert('session_events', { ...row, branch_id: b })).toBe(FK);
    expect(await db.tryInsert('session_events', { ...row, station_id: await db.station(b) })).toBe(
      FK,
    );
  });

  it('keeps the host group of that moment after the group is deleted', async () => {
    const group = await db.hostGroup(a);
    const row = await event({ host_group_id: group });
    await db.insert('session_events', row);
    expect(await db.state('DELETE FROM host_groups WHERE id = $1', [group])).toBeUndefined();
    const [found] = await db.rows('SELECT host_group_id FROM session_events WHERE id = $1', [
      row.id,
    ]);
    expect(found).toEqual({ host_group_id: group });
  });

  it.each(['disable the trigger', 'grant UPDATE to the application'])(
    'the server refuses to start after someone did: %s',
    async (what) => {
      const own = await Db.create();
      try {
        const files = await loadMigrationFiles(defaultMigrationsDir());
        const check = () => own.app((c) => assertReadyForService(c, files));
        await expect(check()).resolves.toBeUndefined();
        await own.super(async (c) => {
          if (what.startsWith('grant')) {
            await c.query(`GRANT UPDATE ON session_events TO ${own.sandbox.appRole}`);
          } else {
            await c.query('ALTER TABLE session_events DISABLE TRIGGER ALL');
          }
        });
        await expect(check()).rejects.toBeInstanceOf(DatabaseStartupError);
      } finally {
        await own.destroy();
      }
    },
  );
});

describe('commands to a seat', () => {
  async function command(type: string, more: Record<string, unknown> = {}) {
    const oneOff = ['message', 'restart', 'shutdown'].includes(type);
    const lock = ['lock', 'unlock'].includes(type);
    return {
      id: randomUUID(),
      branch_id: a,
      station_id: await db.station(a),
      type,
      status: lock ? 'applied' : 'sent',
      message: type === 'message' ? 'Hello' : null,
      requested_by: await db.operator(),
      expires_at: oneOff ? new Date(Date.now() + 30_000) : null,
      ...more,
    };
  }

  it.each(values('StationCommandType'))('stores a %s command', async (type) => {
    expect(await db.tryInsert('host_commands', await command(type))).toBeUndefined();
  });

  it('refuses another type, another branch’s seat and a one-off command without an end', async () => {
    expect(await db.tryInsert('host_commands', await command('format'))).toBe(CHECK);
    expect(
      await db.tryInsert(
        'host_commands',
        await command('lock', { station_id: await db.station(b) }),
      ),
    ).toBe(FK);
    for (const type of ['message', 'restart', 'shutdown']) {
      expect(await db.tryInsert('host_commands', await command(type, { expires_at: null }))).toBe(
        CHECK,
      );
    }
  });

  it('holds a message of 1 to 300 characters, only on a message command', async () => {
    const tryIt = async (type: string, message: string | null) =>
      db.tryInsert('host_commands', await command(type, { message }));
    expect(await tryIt('message', null)).toBe(CHECK);
    expect(await tryIt('message', '')).toBe(CHECK);
    expect(await tryIt('message', 'x'.repeat(301))).toBe(CHECK);
    expect(await tryIt('message', 'x'.repeat(300))).toBeUndefined();
    expect(await tryIt('message', 'two\nlines')).toBeUndefined();
    expect(await tryIt('restart', 'bye')).toBe(CHECK);
  });

  it.each(['done', 'expired', 'duplicate', 'failed'])(
    'records the outcome %s that a PC reports, without changing the command',
    async (outcome) => {
      const row = await command('restart');
      await db.insert('host_commands', row);
      expect(
        await db.state('UPDATE host_commands SET status = $2, result_at = now() WHERE id = $1', [
          row.id,
          outcome,
        ]),
      ).toBeUndefined();
      expect(
        await db.state(`UPDATE host_commands SET type = 'shutdown' WHERE id = $1`, [row.id]),
      ).toBeDefined();
    },
  );
});

describe('rule-10 member sign-in attempts and operator sign-in attempts', () => {
  const attempt = (more: Record<string, unknown>) => ({
    kind: 'customer_login',
    identifier_hash: randomBytes(32).toString('hex'),
    ip: '10.0.0.9',
    succeeded: false,
    attempted_at: new Date(),
    ...more,
  });

  it('records a member’s try with the PC, and only a member’s try names a PC', async () => {
    const device = await db.device(a);
    expect(await db.tryInsert('login_attempts', attempt({ device_id: device }))).toBeUndefined();
    expect(await db.tryInsert('login_attempts', attempt({ device_id: randomUUID() }))).toBe(FK);
    expect(
      await db.tryInsert('login_attempts', attempt({ kind: 'login', device_id: device })),
    ).toBe(CHECK);
  });

  it('keeps member tries in the retention purge', async () => {
    const old = attempt({
      device_id: await db.device(a),
      attempted_at: new Date(Date.now() - 100 * 86_400_000),
    });
    await db.insert('login_attempts', old);
    await db.rows(`SELECT purge_login_attempts(interval '90 days')`);
    const rows = await db.rows('SELECT 1 FROM login_attempts WHERE identifier_hash = $1', [
      old.identifier_hash,
    ]);
    expect(rows).toEqual([]);
  });

  describe('at the real operator sign-in', () => {
    let harness: ApiHarness;
    beforeAll(async () => {
      harness = await ApiHarness.start();
      await harness.query(`INSERT INTO organization (id, name) VALUES (uuidv7(), 'Club')`);
    });
    afterAll(async () => {
      await harness.close();
    });

    const login = (username: string, password: string) =>
      harness.request('POST', '/auth/login', { body: { username, password } });

    /** One wrong password, to learn the hash and address the server counts for this name. */
    async function probe() {
      const operator = await harness.createOperator();
      expect((await login(operator.username, 'wrong password here')).status).toBe(401);
      const [row] = await harness.query(
        `SELECT identifier_hash, ip FROM login_attempts ORDER BY id DESC LIMIT 1`,
      );
      return { operator, hash: row?.identifier_hash as string, ip: row?.ip as string };
    }

    /** A PC, which a member's try names (CHECK login_attempts_device_check). */
    async function pc(): Promise<string> {
      const [row] = await harness.query(
        `INSERT INTO devices (id, branch_id, mac_address) VALUES (uuidv7(), $1, $2) RETURNING id`,
        [await harness.createBranch(), mac()],
      );
      return row?.id as string;
    }

    const flood = async (
      kind: string,
      hash: string,
      ip: string,
      succeeded: boolean,
      count: number,
    ) =>
      harness.query(
        `INSERT INTO login_attempts (kind, identifier_hash, ip, succeeded, attempted_at, device_id)
         SELECT $1, $2, $3::inet, $4, clock_timestamp(), $6::uuid FROM generate_series(1, $5)`,
        [kind, hash, ip, succeeded, count, kind === 'customer_login' ? await pc() : null],
      );

    it('5000 failures of a member with the same name and address do not lock the operator', async () => {
      const { operator, hash, ip } = await probe();
      await flood('customer_login', hash, ip, false, 5000);
      expect((await login(operator.username, PASSWORD)).status).toBe(200);
    });

    it('the same rows counted as operator tries would refuse (the check above is real)', async () => {
      const { operator, hash, ip } = await probe();
      await flood('login', hash, ip, false, 5000);
      expect((await login(operator.username, PASSWORD)).status).toBe(429);
      // Leave the address usable for the next test.
      await harness.query(`UPDATE login_attempts SET attempted_at = now() - interval '2 days'`);
    });

    it('a member’s success does not lift an operator’s lock', async () => {
      const { operator, hash, ip } = await probe();
      await flood('login', hash, ip, false, 20);
      await flood('customer_login', hash, ip, true, 5);
      expect((await login(operator.username, PASSWORD)).status).toBe(429);
    });

    it('a member may have the same user name as an operator', async () => {
      const operator = await harness.createOperator();
      await harness.query(
        `INSERT INTO customers (id, home_branch_id, kind, username, display_name, password_hash, consent_at)
         VALUES (uuidv7(), $1, 'member', $2, 'Same Name', $3, now())`,
        [await harness.createBranch(), operator.username, argon],
      );
      expect((await login(operator.username, PASSWORD)).status).toBe(200);
    });

    it('operator tries are never recorded as member tries', async () => {
      const rows = await harness.query(
        `SELECT DISTINCT kind, device_id FROM login_attempts
         WHERE kind <> 'customer_login' ORDER BY kind`,
      );
      expect(rows).toEqual([{ kind: 'login', device_id: null }]);
    });
  });
});

describe('what Phase 3 adds is not here yet', () => {
  it('a Phase 2 session has no billing period, so it can never be billed later', async () => {
    const rows = await db.rows(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'sessions' AND column_name IN ('billing_period_id', 'next_charge_at')`,
    );
    expect(rows).toEqual([]);
  });
});
