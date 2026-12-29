/**
 * P2-05: members, sessions, commands and member sign-in attempts (migration 0013) against real
 * PostgreSQL, as the application role: what the database itself refuses, and what the role may do.
 */
import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret } from '../../src/common/secret.js';
import { loadConfig } from '../../src/common/config/config.js';
import { authRepository } from '../../src/db/auth-repository.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { Database } from '../../src/db/database.js';
import { DatabaseStartupError } from '../../src/db/errors.js';
import { loadMigrationFiles } from '../../src/db/migrations/files.js';
import { assertReadyForService } from '../../src/db/startup-check.js';
import { identifierHash } from '../../src/modules/auth/identifiers.js';
import { captureLogger, validEnv } from '../helpers.js';
import { rowsOf, Sandbox, sqlStateOfFailure } from './sandbox.js';

const UNIQUE = '23505';
const FOREIGN_KEY = '23503';
const CHECK = '23514';
const DENIED = '42501';
const HASH = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';

let sandbox: Sandbox;
const asApp = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.appUrl(), work);
const run = (sql: string, values: unknown[] = []) =>
  asApp(async (c) => (await c.query(sql, values)).rowCount);
const fails = (sql: string, values: unknown[] = []) => sqlStateOfFailure(run(sql, values));

const branch = randomUUID();
const operator = randomUUID();
let counter = 0;

async function station(): Promise<string> {
  const id = randomUUID();
  await run('INSERT INTO stations (id, branch_id, number, name) VALUES ($1, $2, $3, $4)', [
    id,
    branch,
    ++counter,
    `PC-${counter}`,
  ]);
  return id;
}

async function member(username = `member${++counter}`): Promise<string> {
  const id = randomUUID();
  await run(
    `INSERT INTO customers (id, home_branch_id, kind, username, display_name, password_hash, must_change_password, consent_at)
     VALUES ($1, $2, 'member', $3, 'Member', $4, true, now())`,
    [id, branch, username, HASH],
  );
  return id;
}

async function session(customerId: string, stationId: string): Promise<string> {
  const id = randomUUID();
  await run(
    `INSERT INTO sessions (id, branch_id, station_id, customer_id, started_by, boot_id)
     VALUES ($1, $2, $3, $4, 'pc', $5)`,
    [id, branch, stationId, customerId, randomUUID()],
  );
  return id;
}

const end = (sessionId: string) =>
  run(
    `UPDATE sessions SET status = 'ended', ended_at = now(), end_reason = 'signed_out' WHERE id = $1`,
    [sessionId],
  );

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  await run(`INSERT INTO branches (id, code, name) VALUES ($1, 'AAA', 'A')`, [branch]);
  await run(
    `INSERT INTO operators (id, username, display_name, password_hash) VALUES ($1, 'alex', 'Alex', $2)`,
    [operator, HASH],
  );
});
afterAll(async () => {
  await sandbox.destroy();
});

describe('customers', () => {
  it('keeps a username unique ignoring case', async () => {
    await member('Juan');
    expect(await sqlStateOfFailure(member('jUAN'))).toBe(UNIQUE);
    // An operator name is another table: no collision.
    await expect(member('alex')).resolves.toBeTypeOf('string');
  });

  it('gives a guest no name to sign in with and needs a password and consent for a member', async () => {
    const guest = `INSERT INTO customers (id, home_branch_id, kind, display_name)
      VALUES ($1, $2, 'guest', 'Guest')`;
    await expect(run(guest, [randomUUID(), branch])).resolves.toBe(1);
    await expect(run(guest, [randomUUID(), branch])).resolves.toBe(1);
    expect(
      await fails(
        `INSERT INTO customers (id, home_branch_id, kind, username, display_name)
         VALUES ($1, $2, 'guest', 'guest1', 'Guest')`,
        [randomUUID(), branch],
      ),
    ).toBe(CHECK);
    expect(
      await fails(
        `INSERT INTO customers (id, home_branch_id, kind, username, display_name, password_hash)
         VALUES ($1, $2, 'member', 'noconsent', 'M', $3)`,
        [randomUUID(), branch, HASH],
      ),
    ).toBe(CHECK);
  });

  it('refuses a clear password and is never deleted', async () => {
    const id = await member();
    expect(await fails(`UPDATE customers SET password_hash = 'hunter22' WHERE id = $1`, [id])).toBe(
      CHECK,
    );
    expect(await fails('DELETE FROM customers WHERE id = $1', [id])).toBe(DENIED);
  });
});

describe('what cannot be changed or typed', () => {
  it('keeps the consent time of a member', async () => {
    const id = await member();
    for (const value of ['NULL', "now() - interval '1 day'"]) {
      expect(await fails(`UPDATE customers SET consent_at = ${value} WHERE id = $1`, [id])).toBe(
        'CG002',
      );
    }
  });

  it('refuses control and bidirectional characters in a message, but not a line break', async () => {
    const seat = await station();
    const add = (message: string) =>
      fails(
        `INSERT INTO host_commands (id, branch_id, station_id, type, message, status, requested_by, expires_at)
         VALUES ($1, $2, $3, 'message', $4, 'sent', $5, now() + interval '30 seconds')`,
        [randomUUID(), branch, seat, message, operator],
      );
    for (const bad of [0x01, 0x09, 0x0d, 0x1b, 0x7f, 0x9f, 0x061c, 0x200e, 0x202e, 0x2066]) {
      expect(await add(`a${String.fromCodePoint(bad)}b`), bad.toString(16)).toBe(CHECK);
    }
    expect(await add('Isara na po\nSalamat \u00f1')).toBeUndefined();
  });
});

describe('sessions', () => {
  it('has one open session per customer and per station, pending included', async () => {
    const [someone, other] = [await member(), await member()];
    const [first, second] = [await station(), await station()];
    const open = await session(someone, first);
    await run(`UPDATE sessions SET status = 'pending', pending_since = now() WHERE id = $1`, [
      open,
    ]);
    expect(await sqlStateOfFailure(session(someone, second))).toBe(UNIQUE);
    expect(await sqlStateOfFailure(session(other, first))).toBe(UNIQUE);
    await end(open);
    await expect(session(someone, second)).resolves.toBeTypeOf('string');
    await expect(session(other, first)).resolves.toBeTypeOf('string');
  });

  it('lets exactly one of 20 simultaneous sign-ins of one member through', async () => {
    const someone = await member();
    const seats: string[] = [];
    for (let i = 0; i < 20; i++) seats.push(await station());
    const results = await Promise.allSettled(seats.map((s) => session(someone, s)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('needs a boot id, and a whole ending', async () => {
    const id = await session(await member(), await station());
    expect(await fails('UPDATE sessions SET boot_id = NULL WHERE id = $1', [id])).toBe('23502');
    expect(await fails(`UPDATE sessions SET status = 'ended' WHERE id = $1`, [id])).toBe(CHECK);
    expect(await fails('UPDATE sessions SET ended_at = now() WHERE id = $1', [id])).toBe(CHECK);
    expect(await fails(`UPDATE sessions SET status = 'pending' WHERE id = $1`, [id])).toBe(CHECK);
  });

  it('never changes who and since when, or an ended session, and is never deleted', async () => {
    const id = await session(await member(), await station());
    expect(
      await fails(`UPDATE sessions SET started_at = now() - interval '1 hour' WHERE id = $1`, [id]),
    ).toBe('CG002');
    await end(id);
    expect(
      await fails(
        `UPDATE sessions SET status = 'active', ended_at = NULL, end_reason = NULL WHERE id = $1`,
        [id],
      ),
    ).toBe('CG003');
    expect(await fails('DELETE FROM sessions WHERE id = $1', [id])).toBe(DENIED);
  });

  it('keeps a seat with history from being deleted', async () => {
    const seat = await station();
    await end(await session(await member(), seat));
    expect(await fails('DELETE FROM stations WHERE id = $1', [seat])).toBe(FOREIGN_KEY);
  });
});

describe('session_events is append-only', () => {
  const event = `INSERT INTO session_events (id, session_id, branch_id, type, station_id, end_reason)
    VALUES ($1, $2, $3, $4, $5, $6)`;
  let sessionId: string;
  let seat: string;

  beforeAll(async () => {
    seat = await station();
    sessionId = await session(await member(), seat);
  });

  const add = (type: string, reason: string | null = null) =>
    run(event, [randomUUID(), sessionId, branch, type, seat, reason]);

  it('records a start and an end once each, the end with its reason', async () => {
    await expect(add('started')).resolves.toBe(1);
    expect(await sqlStateOfFailure(add('started'))).toBe(UNIQUE);
    await expect(add('pending')).resolves.toBe(1);
    await expect(add('pending')).resolves.toBe(1);
    expect(await sqlStateOfFailure(add('ended'))).toBe(CHECK);
    expect(await sqlStateOfFailure(add('resumed', 'signed_out'))).toBe(CHECK);
    await expect(add('ended', 'signed_out')).resolves.toBe(1);
    expect(await sqlStateOfFailure(add('ended', 'signed_out'))).toBe(UNIQUE);
  });

  it.each([
    'UPDATE session_events SET occurred_at = now()',
    'DELETE FROM session_events',
    'TRUNCATE session_events',
  ])('refuses %s for the application role and for the owner', async (sql) => {
    expect(await fails(sql)).toBe(DENIED);
    const asOwner = sandbox.as(sandbox.migratorUrl(), (c) => c.query(sql));
    expect(await sqlStateOfFailure(asOwner)).toBe('CG001');
  });
});

describe('host_commands', () => {
  const insert = `INSERT INTO host_commands (id, branch_id, station_id, type, message, status, requested_by, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;

  it('holds a text only for a message, an expiry only for a one-off command', async () => {
    const seat = await station();
    const later = new Date(Date.now() + 30_000);
    const add = (
      type: string,
      status: string,
      message: string | null = null,
      expires: Date | null = null,
    ) => fails(insert, [randomUUID(), branch, seat, type, message, status, operator, expires]);
    expect(await add('lock', 'applied')).toBeUndefined();
    expect(await add('wake', 'sent')).toBeUndefined();
    expect(await add('message', 'sent', 'Closing soon', later)).toBeUndefined();
    expect(await add('message', 'sent', null, later)).toBe(CHECK);
    expect(await add('restart', 'sent')).toBe(CHECK);
    expect(await add('restart', 'applied', null, later)).toBe(CHECK);
    expect(await add('lock', 'sent')).toBe(CHECK);
    expect(await fails(`UPDATE host_commands SET type = 'unlock' WHERE type = 'lock'`)).toBe(
      'CG002',
    );
    expect(await fails('DELETE FROM host_commands')).toBe(DENIED);
  });
});

describe('member sign-in attempts and operator ones', () => {
  const key = new Secret('k'.repeat(32));
  const ip = '192.0.2.10';
  const windows = { pairSeconds: 900, userSeconds: 3600, ipSeconds: 900 };

  it('do not count against each other for the same name and address', async () => {
    const operatorName = identifierHash(key, 'login', 'alex');
    const memberName = identifierHash(key, 'customer_login', 'alex');
    expect(memberName).not.toBe(operatorName);
    // Even a member row under the operator's hash is not counted: the kinds keep them apart.
    const at = randomUUID();
    await run(
      `INSERT INTO devices (id, branch_id, mac_address) VALUES ($1, $2, '02:aa:00:00:00:02')`,
      [at, branch],
    );
    for (const hash of [memberName, operatorName]) {
      for (let i = 0; i < 30; i++) {
        await run(
          `INSERT INTO login_attempts (kind, identifier_hash, ip, succeeded, device_id)
           VALUES ('customer_login', $1, $2, false, $3)`,
          [hash, ip, at],
        );
      }
    }
    const { logger } = captureLogger();
    const database = Database.fromConfig(
      loadConfig({ ...validEnv, DATABASE_URL: sandbox.appUrl() }),
      logger,
    );
    try {
      const stats = () =>
        database.withTransaction({ isolation: 'read committed' }, (tx) =>
          authRepository.attemptStats(tx, operatorName, ip, windows),
        );
      expect(await stats()).toMatchObject({ pairFailures: 0, userFailures: 0, ipFailures: 0 });
      // The other way round: an operator failure is not a member one.
      await database.withTransaction({ isolation: 'read committed' }, (tx) =>
        authRepository.recordAttempt(tx, {
          identifierHash: operatorName,
          ip,
          succeeded: false,
        }),
      );
      expect(await stats()).toMatchObject({ pairFailures: 1, userFailures: 1, ipFailures: 1 });
    } finally {
      await database.close();
    }
    const rows = await asApp((c) =>
      rowsOf(c, `SELECT count(*)::int AS n FROM login_attempts WHERE kind = 'customer_login'`),
    );
    expect(rows[0]?.n).toBe(60);
  });

  it('name a PC exactly on a member or staff code attempt', async () => {
    const insert = `INSERT INTO login_attempts (kind, identifier_hash, ip, succeeded, device_id)
      VALUES ($1, $2, $3, false, $4)`;
    const hash = 'c'.repeat(64);
    const pc = randomUUID();
    await run(
      `INSERT INTO devices (id, branch_id, mac_address) VALUES ($1, $2, '02:aa:00:00:00:01')`,
      [pc, branch],
    );
    await expect(run(insert, ['customer_login', hash, ip, pc])).resolves.toBe(1);
    await expect(run(insert, ['staff_unlock', hash, ip, pc])).resolves.toBe(1);
    for (const kind of ['login', 'password_change']) {
      expect(await fails(insert, [kind, hash, ip, pc])).toBe(CHECK);
    }
    for (const kind of ['customer_login', 'staff_unlock']) {
      expect(await fails(insert, [kind, hash, ip, null])).toBe(CHECK);
    }
    expect(await fails(insert, ['customer_login', hash, ip, randomUUID()])).toBe(FOREIGN_KEY);
  });
});

describe('the start-up check covers the new protections', () => {
  const verdict = async () => {
    const files = await loadMigrationFiles(defaultMigrationsDir());
    return asApp(async (c) => {
      try {
        await assertReadyForService(c, files);
        return 'ready';
      } catch (err) {
        return (err as DatabaseStartupError).code;
      }
    });
  };
  const owner = (sql: string) => sandbox.as(sandbox.migratorUrl(), (c) => c.query(sql));

  it.each(
    ['devices', 'setup_keys', 'sessions', 'customers', 'host_commands'].flatMap((table) =>
      ['DELETE', 'TRUNCATE', 'TRIGGER'].map((right) => [right, table] as const),
    ),
  )('refuses to serve when the server may %s %s', async (right, table) => {
    expect(await verdict()).toBe('ready');
    await owner(`GRANT ${right} ON ${table} TO ${sandbox.appRole}`);
    try {
      expect(await verdict()).toBe('security_guards_unprotected');
    } finally {
      await owner(`REVOKE ${right} ON ${table} FROM ${sandbox.appRole}`);
    }
    expect(await verdict()).toBe('ready');
  });

  it.each([
    'audit_log_actor_type_v2_check',
    'audit_log_device_actor_check',
    'setup_keys_key_hash_check',
    'setup_keys_key_id_check',
    'branch_pc_settings_staff_code_check',
    'customers_password_hash_check',
  ])('refuses to serve without %s', async (name) => {
    const [row] = await sandbox.as(sandbox.superUrl(), (c) =>
      rowsOf(
        c,
        `SELECT conrelid::regclass::text AS "table", pg_get_constraintdef(oid) AS def
         FROM pg_constraint WHERE conname = $1`,
        [name],
      ),
    );
    await owner(`ALTER TABLE ${row?.table as string} DROP CONSTRAINT ${name}`);
    try {
      expect(await verdict()).toBe('security_guards_unprotected');
    } finally {
      await owner(
        `ALTER TABLE ${row?.table as string} ADD CONSTRAINT ${name} ${row?.def as string}`,
      );
    }
    expect(await verdict()).toBe('ready');
  });
});

describe('the application role', () => {
  it('has exactly the rights of 03 section 4', async () => {
    const rights = {
      customers: 'INSERT,SELECT,UPDATE',
      sessions: 'INSERT,SELECT,UPDATE',
      session_events: 'INSERT,SELECT',
      host_commands: 'INSERT,SELECT,UPDATE',
    };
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
});
