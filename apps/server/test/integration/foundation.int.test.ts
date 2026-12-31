import { randomBytes, randomUUID } from 'node:crypto';
import { cp, readdir } from 'node:fs/promises';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret } from '../../src/common/secret.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { DatabaseStartupError, MigrationError } from '../../src/db/errors.js';
import { APPEND_ONLY_REGISTRY } from '../../src/db/guards.js';
import { loadMigrationFiles } from '../../src/db/migrations/files.js';
import { migrate } from '../../src/db/migrations/runner.js';
import { assertReadyForService } from '../../src/db/startup-check.js';
import { describeDrizzle } from '../../src/db/schema/describe.js';
import { checkSchema, compareSchemas } from '../../src/db/schema/compare.js';
import { introspectDatabase } from '../../src/db/schema/introspect.js';
import { schemaTables } from '../../src/db/schema/index.js';
import { appendOnlyViolations } from './invariants.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

/**
 * P1-08: the foundation migration (0002), its constraints, the rights of the application role,
 * the append-only guard of audit_log and the match with the Drizzle schema. Everything runs against
 * real roles through the published port, never `docker exec` as the superuser (the superuser only
 * sets up and looks at the catalog, or proves that a bypass attempt fails).
 */

const hex = (c: string) => c.repeat(64);
const now = '2026-12-21T10:00:00Z';
const later = '2026-12-22T10:00:00Z';
const argon = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';

let sandbox: Sandbox;
let asApp: <T>(work: (c: Client) => Promise<T>) => Promise<T>;
let asMigrator: <T>(work: (c: Client) => Promise<T>) => Promise<T>;
let asSuper: <T>(work: (c: Client) => Promise<T>) => Promise<T>;

beforeAll(async () => {
  sandbox = await Sandbox.create();
  asApp = (work) => sandbox.as(sandbox.appUrl(), work);
  asMigrator = (work) => sandbox.as(sandbox.migratorUrl(), work);
  asSuper = (work) => sandbox.as(sandbox.superUrl(), work);
  const result = await sandbox.migrate(defaultMigrationsDir());
  // Every file of the folder, in order; the first five are pinned by name, later tasks add to the end.
  expect(result.applied).toEqual(
    (await loadMigrationFiles(defaultMigrationsDir())).map((file) => file.filename),
  );
  expect(result.applied.slice(0, 5)).toEqual([
    '0001_baseline.sql',
    '0002_foundation.sql',
    '0003_foundation_hardening.sql',
    '0004_foundation_hardening_2.sql',
    '0005_foundation_hardening_3.sql',
  ]);
  expect(result.applied).toContain('0006_outbox_delivery_state.sql');
  expect(result.applied).toContain('0007_pgboss_schema.sql');
});
afterAll(async () => {
  await sandbox.destroy();
});

/** The SQLSTATE of a statement run as the application role (a failed one leaves nothing behind). */
const appState = (text: string, values?: unknown[]) =>
  asApp((c) => sqlStateOfFailure(c.query(text, values)));
const migratorState = (text: string, values?: unknown[]) =>
  asMigrator((c) => sqlStateOfFailure(c.query(text, values)));

async function insertOperator(
  c: Client,
  overrides: Partial<Record<string, unknown>> = {},
): Promise<string> {
  const row = {
    id: randomUUID(),
    username: `user${Math.random().toString(36).slice(2, 10)}`,
    display_name: 'Test Operator',
    password_hash: argon,
    ...overrides,
  };
  const keys = Object.keys(row);
  await c.query(
    `INSERT INTO operators (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(row),
  );
  return row.id;
}

async function insertBranch(
  c: Client,
  code = `B${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
) {
  const id = randomUUID();
  await c.query(`INSERT INTO branches (id, code, name) VALUES ($1, $2, 'Branch')`, [id, code]);
  return id;
}

async function insertSession(
  c: Client,
  operatorId: string,
  overrides: Record<string, unknown> = {},
) {
  const row = {
    id: randomUUID(),
    operator_id: operatorId,
    app: 'manager_web',
    refresh_token_hash: randomBytes(32).toString('hex'),
    created_at: now,
    last_used_at: now,
    expires_at: later,
    absolute_expires_at: '2027-01-20T10:00:00Z',
    ...overrides,
  };
  const keys = Object.keys(row);
  await c.query(
    `INSERT INTO operator_sessions (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(row),
  );
  return row;
}

describe('tables', () => {
  it('creates exactly the tables of 03 sections 3 and 4, the retired-token table, and nothing else', async () => {
    const rows = await asApp((c) =>
      rowsOf(
        c,
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
      ),
    );
    expect(rows.map((r) => r.table_name)).toEqual([
      'audit_log',
      'branch_pc_settings',
      'branches',
      'customers',
      'devices',
      'host_commands',
      'host_groups',
      'hosts',
      'idempotency_keys',
      'layout_items',
      'layouts',
      'login_attempts',
      'operator_assignments',
      'operator_session_retired_tokens',
      'operator_sessions',
      'operators',
      'organization',
      'outbox_deliveries',
      'outbox_events',
      'permission_set_items',
      'permission_sets',
      'schema_migrations',
      'session_events',
      'sessions',
      'settings',
      'setup_keys',
      'stations',
    ]);
  });

  it('seeds only the Owner system set: no organization, no operator, no password', async () => {
    const counts = await asApp((c) =>
      rowsOf(
        c,
        `SELECT (SELECT count(*) FROM organization)::int AS organizations,
                (SELECT count(*) FROM operators)::int AS operators,
                (SELECT count(*) FROM branches)::int AS branches,
                (SELECT count(*) FROM permission_set_items)::int AS items,
                (SELECT count(*) FROM audit_log)::int AS audit`,
      ),
    );
    expect(counts).toEqual([{ organizations: 0, operators: 0, branches: 0, items: 0, audit: 0 }]);
    const sets = await asApp((c) =>
      rowsOf(c, `SELECT name, system_key, version FROM permission_sets`),
    );
    expect(sets).toEqual([{ name: 'Owner', system_key: 'owner', version: 1 }]);
  });

  it('has no key default: ids come from the server', async () => {
    const rows = await asApp((c) =>
      rowsOf(
        c,
        `SELECT table_name FROM information_schema.columns
         WHERE table_schema = 'public' AND column_name = 'id' AND data_type = 'uuid' AND column_default IS NOT NULL`,
      ),
    );
    expect(rows).toEqual([]);
  });

  it('stores times as timestamptz and no column as float, numeric or money', async () => {
    const rows = await asApp((c) =>
      rowsOf(
        c,
        `SELECT table_name, column_name, data_type FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name <> 'schema_migrations'
           AND (data_type IN ('real', 'double precision', 'numeric', 'money', 'timestamp without time zone')
                OR column_name LIKE '%\\_at' AND data_type <> 'timestamp with time zone')`,
      ),
    );
    expect(rows).toEqual([]);
  });
});

describe('organization', () => {
  it('refuses a second row, even with another id, and keeps a delete from the application role', async () => {
    await asApp((c) =>
      c.query(`INSERT INTO organization (id, name) VALUES ($1, 'Club')`, [randomUUID()]),
    );
    expect(
      await appState(`INSERT INTO organization (id, name) VALUES ($1, 'Other')`, [randomUUID()]),
    ).toBe('23505');
    expect(
      await migratorState(`INSERT INTO organization (id, name) VALUES ($1, 'Other')`, [
        randomUUID(),
      ]),
    ).toBe('23505');
    expect(await appState('DELETE FROM organization')).toBe('42501');
    const [row] = await asApp((c) =>
      rowsOf(c, 'SELECT currency, time_zone, default_locale, version FROM organization'),
    );
    expect(row).toEqual({
      currency: 'PHP',
      time_zone: 'Asia/Manila',
      default_locale: 'en',
      version: 1,
    });
  });

  it('can be renamed but never change its currency or id (money is stored in it)', async () => {
    await asApp((c) => c.query(`UPDATE organization SET name = 'Renamed', version = 2`));
    expect(await appState(`UPDATE organization SET currency = 'USD'`)).toBe('CG002');
    expect(await migratorState(`UPDATE organization SET currency = 'USD'`)).toBe('CG002');
    expect(await appState(`UPDATE organization SET id = $1`, [randomUUID()])).toBe('CG002');
  });

  it.each([
    ['an empty name', `UPDATE organization SET name = ''`],
    [
      'a name with a bidirectional control character',
      `UPDATE organization SET name = E'a\\u202eb'`,
    ],
    ['a bad time zone text', `UPDATE organization SET time_zone = 'Asia Manila'`],
    ['a bad locale', `UPDATE organization SET default_locale = 'EN'`],
    ['version zero', `UPDATE organization SET version = 0`],
  ])('refuses %s', async (_name, statement) => {
    expect(await appState(statement)).toBe('23514');
  });
});

describe('organization currency check', () => {
  it.each(['php', 'PH', '1HP'])(
    'refuses the currency %s (checked with the guard off)',
    async (currency) => {
      const state = await asMigrator(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('ALTER TABLE organization DISABLE TRIGGER organization_immutable');
          return await sqlStateOfFailure(
            c.query('UPDATE organization SET currency = $1', [currency]),
          );
        } finally {
          await c.query('ROLLBACK');
        }
      });
      expect(state).toBe('23514');
    },
  );
});

describe('branches', () => {
  it('refuses a duplicate code without regard to case, and a lower case code', async () => {
    await asApp((c) => insertBranch(c, 'MAIN'));
    expect(
      await appState(`INSERT INTO branches (id, code, name) VALUES ($1, 'MAIN', 'x')`, [
        randomUUID(),
      ]),
    ).toBe('23505');
    expect(
      await appState(`INSERT INTO branches (id, code, name) VALUES ($1, 'main', 'x')`, [
        randomUUID(),
      ]),
    ).toBe('23514');
    expect(
      await appState(`INSERT INTO branches (id, code, name) VALUES ($1, 'A', 'x')`, [randomUUID()]),
    ).toBe('23514');
    expect(
      await appState(
        `INSERT INTO branches (id, code, name, status) VALUES ($1, 'ZED', 'x', 'closed')`,
        [randomUUID()],
      ),
    ).toBe('23514');
  });

  it('archives but never changes its code or is deleted by the application role', async () => {
    await asApp((c) =>
      c.query(`UPDATE branches SET status = 'archived', version = 2 WHERE code = 'MAIN'`),
    );
    expect(await appState(`UPDATE branches SET code = 'OTHER' WHERE code = 'MAIN'`)).toBe('CG002');
    expect(await appState(`DELETE FROM branches`)).toBe('42501');
  });
});

describe('operators', () => {
  it('refuses a duplicate username without regard to case', async () => {
    await asApp((c) => insertOperator(c, { username: 'Alice.Smith' }));
    expect(
      await asApp((c) => sqlStateOfFailure(insertOperator(c, { username: 'alice.smith' }))),
    ).toBe('23505');
    expect(
      await asApp((c) => sqlStateOfFailure(insertOperator(c, { username: 'ALICE.SMITH' }))),
    ).toBe('23505');
  });

  it.each([
    ['a short username', { username: 'ab' }],
    ['a username with a space', { username: 'a b c' }],
    ['a plain text password', { password_hash: 'secret-password' }],
    ['a plain text PIN', { pin_hash: '1234' }],
    ['a bad status', { status: 'locked' }],
    ['a display name with a control character', { display_name: 'a\u0007b' }],
    [
      'a must_change_by without must_change_password',
      { must_change_password: false, must_change_by: later },
    ],
    ['auth_version zero', { auth_version: 0 }],
  ])('refuses %s', async (_name, overrides) => {
    expect(await asApp((c) => sqlStateOfFailure(insertOperator(c, overrides)))).toBe('23514');
  });

  it('defaults to a forced password change and takes a temporary password with an expiry', async () => {
    const id = await asApp((c) => insertOperator(c, { must_change_by: later }));
    const [row] = await asApp((c) =>
      rowsOf(
        c,
        'SELECT status, must_change_password, auth_version, version FROM operators WHERE id = $1',
        [id],
      ),
    );
    expect(row).toEqual({
      status: 'active',
      must_change_password: true,
      auth_version: 1,
      version: 1,
    });
  });

  it('is never deleted by the application role and keeps its id', async () => {
    expect(await appState('DELETE FROM operators')).toBe('42501');
    expect(await appState('UPDATE operators SET id = $1', [randomUUID()])).toBe('CG002');
  });
});

describe('permission sets and assignments', () => {
  it('refuses a duplicate set name without regard to case', async () => {
    await asApp((c) =>
      c.query(`INSERT INTO permission_sets (id, name) VALUES ($1, 'Cashier')`, [randomUUID()]),
    );
    expect(
      await appState(`INSERT INTO permission_sets (id, name) VALUES ($1, 'CASHIER')`, [
        randomUUID(),
      ]),
    ).toBe('23505');
    expect(
      await appState(`INSERT INTO permission_sets (id, name) VALUES ($1, 'owner')`, [randomUUID()]),
    ).toBe('23505');
  });

  it('refuses a second set with the same system_key, and a bad one', async () => {
    expect(
      await appState(
        `INSERT INTO permission_sets (id, name, system_key) VALUES ($1, 'Another', 'owner')`,
        [randomUUID()],
      ),
    ).toBe('23505');
    expect(
      await appState(
        `INSERT INTO permission_sets (id, name, system_key) VALUES ($1, 'Another', 'Owner 2')`,
        [randomUUID()],
      ),
    ).toBe('23514');
  });

  it('cannot change or delete the Owner set, as the application role or the migration role', async () => {
    for (const run of [appState, migratorState]) {
      expect(await run(`UPDATE permission_sets SET name = 'Boss' WHERE system_key = 'owner'`)).toBe(
        'CG003',
      );
      expect(
        await run(`UPDATE permission_sets SET system_key = NULL WHERE system_key = 'owner'`),
      ).toBe('CG002');
      expect(await run(`DELETE FROM permission_sets WHERE system_key = 'owner'`)).toBe('CG003');
    }
    expect(
      await appState(
        `UPDATE permission_sets SET name = 'Teller', version = 2 WHERE name = 'Cashier'`,
      ),
    ).toBeUndefined();
    expect(
      await appState(
        `UPDATE permission_sets SET name = 'Cashier', version = 3 WHERE name = 'Teller'`,
      ),
    ).toBeUndefined();
  });

  it('keeps items with their set, deletes them with it, and refuses a malformed key', async () => {
    const setId = randomUUID();
    await asApp(async (c) => {
      await c.query(`INSERT INTO permission_sets (id, name) VALUES ($1, 'Temp')`, [setId]);
      await c.query(
        `INSERT INTO permission_set_items VALUES ($1, 'hosts.view'), ($1, 'hosts.remote_access')`,
        [setId],
      );
    });
    expect(
      await appState(`INSERT INTO permission_set_items VALUES ($1, 'hosts.view')`, [setId]),
    ).toBe('23505');
    expect(
      await appState(`INSERT INTO permission_set_items VALUES ($1, 'Hosts View')`, [setId]),
    ).toBe('23514');
    expect(
      await appState(`INSERT INTO permission_set_items VALUES ($1, 'hosts.view')`, [randomUUID()]),
    ).toBe('23503');
    expect(await appState(`UPDATE permission_set_items SET permission_key = 'hosts.manage'`)).toBe(
      '42501',
    );
    await asApp((c) => c.query(`DELETE FROM permission_sets WHERE id = $1`, [setId]));
    const [row] = await asApp((c) =>
      rowsOf(
        c,
        `SELECT count(*)::int AS n FROM permission_set_items WHERE permission_set_id = $1`,
        [setId],
      ),
    );
    expect(row).toEqual({ n: 0 });
  });

  it('treats a missing branch as equal for the uniqueness of an assignment, and refuses a set in use', async () => {
    const [operatorId, branchId, otherBranchId, setId] = await asApp(async (c) => [
      await insertOperator(c),
      await insertBranch(c),
      await insertBranch(c),
      randomUUID(),
    ]);
    const assign = (branch: string | null) =>
      appState(
        `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id) VALUES ($1, $2, $3, $4)`,
        [randomUUID(), operatorId, setId, branch],
      );
    await asApp((c) =>
      c.query(`INSERT INTO permission_sets (id, name) VALUES ($1, 'Manager')`, [setId]),
    );
    expect(await assign(null)).toBeUndefined();
    expect(await assign(null)).toBe('23505');
    expect(await assign(branchId)).toBeUndefined();
    expect(await assign(branchId)).toBe('23505');
    expect(await assign(otherBranchId)).toBeUndefined();
    expect(await assign(randomUUID())).toBe('23503');
    expect(await appState(`DELETE FROM permission_sets WHERE id = $1`, [setId])).toBe('23503');
    expect(await appState(`UPDATE operator_assignments SET branch_id = NULL`)).toBe('42501');
    await asApp((c) =>
      c.query(`DELETE FROM operator_assignments WHERE operator_id = $1`, [operatorId]),
    );
  });
});

describe('operator sessions and login attempts', () => {
  it('has one row per family with the fields the contract returns, and a unique current token', async () => {
    const operatorId = await asApp((c) => insertOperator(c));
    const session = await asApp((c) =>
      insertSession(c, operatorId, { device_label: 'Office laptop' }),
    );
    expect(
      await asApp((c) =>
        sqlStateOfFailure(
          insertSession(c, operatorId, { refresh_token_hash: session.refresh_token_hash }),
        ),
      ),
    ).toBe('23505');
    expect(await asApp((c) => sqlStateOfFailure(insertSession(c, randomUUID())))).toBe('23503');
  });

  it.each([
    ['an unknown app', { app: 'client' }],
    ['a token hash that is not 64 hex digits', { refresh_token_hash: 'abc' }],
    ['last use before creation', { last_used_at: '2026-12-20T10:00:00Z' }],
    ['an absolute expiry that is not after creation', { absolute_expires_at: now }],
    ['an idle expiry after the absolute one', { expires_at: '2027-02-01T00:00:00Z' }],
    ['a revoked_at without a reason', { revoked_at: later }],
    ['a reason without revoked_at', { revoked_reason: 'signed_out' }],
    ['a reason with capital letters', { revoked_at: later, revoked_reason: 'Signed Out' }],
    ['a negative failure counter', { password_change_failures: -1 }],
    ['a device label with a bidirectional control character', { device_label: 'a\u202eb' }],
    ['an empty device label', { device_label: '' }],
  ])('refuses %s', async (_name, overrides) => {
    const operatorId = await asApp((c) => insertOperator(c));
    expect(await asApp((c) => sqlStateOfFailure(insertSession(c, operatorId, overrides)))).toBe(
      '23514',
    );
  });

  it('rotates the token in one conditional update; a second use of the old token changes nothing', async () => {
    const operatorId = await asApp((c) => insertOperator(c));
    const session = await asApp((c) => insertSession(c, operatorId));
    const next = randomBytes(32).toString('hex');
    const rotate = (client: Client, from: string, to: string) =>
      client.query(
        `UPDATE operator_sessions SET refresh_token_hash = $2, last_used_at = $3, expires_at = $4
         WHERE refresh_token_hash = $1 AND revoked_at IS NULL AND absolute_expires_at > $3 RETURNING id`,
        [from, to, later, '2026-12-29T10:00:00Z'],
      );
    await asApp(async (c) => {
      const first = await rotate(c, session.refresh_token_hash, next);
      expect(first.rows).toEqual([{ id: session.id }]);
      // The database filed the old token itself (trigger); the application does not insert it.
      const second = await rotate(c, session.refresh_token_hash, randomBytes(32).toString('hex'));
      expect(second.rowCount).toBe(0);
      const reuse = await c.query(
        `SELECT session_id FROM operator_session_retired_tokens WHERE token_hash = $1`,
        [session.refresh_token_hash],
      );
      expect(reuse.rows).toEqual([{ session_id: session.id }]);
      const revoked = await c.query(
        `UPDATE operator_sessions SET revoked_at = $2, revoked_reason = 'refresh_reuse_detected' WHERE id = $1`,
        [session.id, later],
      );
      expect(revoked.rowCount).toBe(1);
    });
    expect(
      await appState(
        `INSERT INTO operator_session_retired_tokens (token_hash, session_id) VALUES ($1, $2)`,
        [session.refresh_token_hash, session.id],
      ),
    ).toBe('42501');
  });

  it('lets exactly one of 20 parallel rotations of the same token win', async () => {
    const operatorId = await asApp((c) => insertOperator(c));
    const session = await asApp((c) => insertSession(c, operatorId));
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        asApp((c) =>
          c.query(
            `UPDATE operator_sessions SET refresh_token_hash = $2, last_used_at = $3
             WHERE refresh_token_hash = $1 AND revoked_at IS NULL`,
            [session.refresh_token_hash, randomBytes(32).toString('hex'), later],
          ),
        ),
      ),
    );
    expect(results.filter((r) => r.rowCount === 1)).toHaveLength(1);
  });

  it('keeps the id (the sid), the operator, the app and both lifetimes of a family fixed', async () => {
    const [operatorId, otherOperatorId] = await asApp(async (c) => [
      await insertOperator(c),
      await insertOperator(c),
    ]);
    const { id } = await asApp((c) => insertSession(c, operatorId));
    for (const [column, value] of [
      ['id', randomUUID()],
      ['operator_id', otherOperatorId],
      ['app', 'manager_mobile'],
      ['created_at', '2026-12-21T09:00:00Z'],
      ['absolute_expires_at', '2027-03-01T00:00:00Z'],
    ] as const) {
      expect(
        await appState(`UPDATE operator_sessions SET ${column} = $2 WHERE id = $1`, [id, value]),
      ).toBe('CG002');
    }
    expect(await appState(`DELETE FROM operator_sessions`)).toBe('42501');
    expect(await appState(`UPDATE operator_session_retired_tokens SET retired_at = now()`)).toBe(
      '42501',
    );
    expect(await appState(`DELETE FROM operator_session_retired_tokens`)).toBe('42501');
  });

  it('lists the active sessions of one operator through a partial index', async () => {
    const [row] = await asApp((c) =>
      rowsOf(
        c,
        `SELECT indexdef FROM pg_indexes WHERE indexname = 'operator_sessions_operator_active_idx'`,
      ),
    );
    expect(String(row?.indexdef)).toContain('(operator_id) WHERE (revoked_at IS NULL)');
  });

  it('records login attempts by keyed hash, takes ids from the identity and cannot be updated or deleted directly', async () => {
    await asApp(async (c) => {
      await c.query(
        `INSERT INTO login_attempts (identifier_hash, ip, succeeded) VALUES ($1, '203.0.113.7', false)`,
        [hex('a')],
      );
      await c.query(
        `INSERT INTO login_attempts (kind, identifier_hash, ip, succeeded) VALUES ('password_change', $1, '2001:db8::1', false)`,
        [hex('b')],
      );
      const ids = (await rowsOf(c, 'SELECT id FROM login_attempts ORDER BY id')).map((r) =>
        Number(r.id),
      );
      expect(new Set(ids).size).toBe(ids.length);
    });
    expect(
      await appState(
        `INSERT INTO login_attempts (identifier_hash, ip, succeeded) VALUES ('alice', '203.0.113.7', false)`,
      ),
    ).toBe('23514');
    expect(
      await appState(
        `INSERT INTO login_attempts (kind, identifier_hash, ip, succeeded) VALUES ('other', $1, '203.0.113.7', false)`,
        [hex('a')],
      ),
    ).toBe('23514');
    expect(
      await appState(
        `INSERT INTO login_attempts (id, identifier_hash, ip, succeeded) VALUES (1, $1, '203.0.113.7', false)`,
        [hex('a')],
      ),
    ).toBe('428C9');
    expect(await appState(`UPDATE login_attempts SET succeeded = true`)).toBe('42501');
    // Retention is by purge_login_attempts (hardening.int.test.ts); there is no DELETE right.
    expect(await appState(`DELETE FROM login_attempts`)).toBe('42501');
  });
});

describe('idempotency keys', () => {
  const insert = (scope: string, key: string, hash = hex('a'), status = 201) =>
    appState(
      `INSERT INTO idempotency_keys (scope, key, request_hash, response_status, response_body) VALUES ($1, $2, $3, $4, '{"ok":true}')`,
      [scope, key, hash, status],
    );

  it('is unique per scope and key, so the same key of another caller is a different entry', async () => {
    const key = randomUUID();
    expect(await insert('operator:a:POST:/api/v1/operators', key)).toBeUndefined();
    expect(await insert('operator:a:POST:/api/v1/operators', key)).toBe('23505');
    expect(await insert('operator:b:POST:/api/v1/operators', key)).toBeUndefined();
  });

  it('stores a digest, not a body, and refuses anything else as the request hash', async () => {
    expect(await insert('operator:a:POST:/x', randomUUID(), 'password123')).toBe('23514');
    expect(await insert('operator:a:POST:/x', randomUUID(), hex('a'), 99)).toBe('23514');
    expect(await insert('', randomUUID())).toBe('23514');
  });

  it('never changes or deletes a stored response directly (purge is a function)', async () => {
    expect(await appState(`UPDATE idempotency_keys SET response_status = 500`)).toBe('42501');
    expect(await appState(`DELETE FROM idempotency_keys`)).toBe('42501');
  });
});

describe('outbox', () => {
  const eventId = randomUUID();
  it('stores an event and one delivery per consumer', async () => {
    await asApp(async (c) => {
      await c.query(
        `INSERT INTO outbox_events (id, type, aggregate_type, aggregate_id, payload, occurred_at) VALUES ($1, 'operator.created', 'operator', $2, '{}', $3)`,
        [eventId, randomUUID(), now],
      );
      await c.query(
        `INSERT INTO outbox_deliveries (event_id, consumer) VALUES ($1, 'websocket'), ($1, 'audit-export')`,
        [eventId],
      );
    });
    expect(
      await appState(
        `INSERT INTO outbox_deliveries (event_id, consumer) VALUES ($1, 'websocket')`,
        [eventId],
      ),
    ).toBe('23505');
    expect(
      await appState(
        `INSERT INTO outbox_deliveries (event_id, consumer) VALUES ($1, 'websocket')`,
        [randomUUID()],
      ),
    ).toBe('23503');
  });

  it.each([
    ['a status outside the three', `UPDATE outbox_deliveries SET status = 'done'`],
    ['negative attempts', `UPDATE outbox_deliveries SET attempts = -1`],
    ['a changed event id', `UPDATE outbox_deliveries SET event_id = gen_random_uuid()`],
  ])('refuses %s', async (_name, statement) => {
    expect(['23514', 'CG002']).toContain(await appState(statement));
  });

  it('lets the worker update a delivery, and finds the due ones through a partial index', async () => {
    await asApp(async (c) => {
      await c.query(
        `UPDATE outbox_deliveries SET status = 'delivered', delivered_at = now(), attempts = attempts + 1 WHERE consumer = 'websocket'`,
      );
    });
    const [row] = await asApp((c) =>
      rowsOf(c, `SELECT indexdef FROM pg_indexes WHERE indexname = 'outbox_deliveries_due_idx'`),
    );
    expect(String(row?.indexdef)).toContain(
      "(consumer, next_attempt_at) WHERE (status = 'pending'::text)",
    );
  });

  it('refuses events that are not objects or have a bad type, and cannot change or delete an event', async () => {
    expect(
      await appState(
        `INSERT INTO outbox_events (id, type, aggregate_type, aggregate_id, payload, occurred_at) VALUES ($1, 'Bad Type', 'x', $2, '{}', $3)`,
        [randomUUID(), randomUUID(), now],
      ),
    ).toBe('23514');
    expect(
      await appState(
        `INSERT INTO outbox_events (id, type, aggregate_type, aggregate_id, payload, occurred_at) VALUES ($1, 'a.b', 'x', $2, '[]', $3)`,
        [randomUUID(), randomUUID(), now],
      ),
    ).toBe('23514');
    expect(await appState(`UPDATE outbox_events SET payload = '{}'`)).toBe('42501');
    expect(await appState(`DELETE FROM outbox_events`)).toBe('42501');
  });
});

describe('settings', () => {
  it('is unique per branch and key, with the organization level (no branch) counted as one', async () => {
    const branchId = await asApp((c) => insertBranch(c));
    const put = (branch: string | null, key: string, value: string | null, secret?: Buffer) =>
      appState(
        `INSERT INTO settings (id, branch_id, key, value, encrypted_value) VALUES ($1, $2, $3, $4::jsonb, $5)`,
        [randomUUID(), branch, key, value, secret ?? null],
      );
    expect(await put(null, 'ui.theme', '"dark"')).toBeUndefined();
    expect(await put(null, 'ui.theme', '"light"')).toBe('23505');
    expect(await put(branchId, 'ui.theme', '"light"')).toBeUndefined();
    expect(await put(branchId, 'ui.theme', '"dark"')).toBe('23505');
    expect(await put(null, 'idempotency.hmac_key', null, Buffer.from([1, 2, 3]))).toBeUndefined();
  });

  it('holds a value or an encrypted value, never both and never neither', async () => {
    const put = (key: string, value: string | null, secret: Buffer | null) =>
      appState(
        `INSERT INTO settings (id, key, value, encrypted_value) VALUES ($1, $2, $3::jsonb, $4)`,
        [randomUUID(), key, value, secret],
      );
    expect(await put('a.one', '1', Buffer.from([1]))).toBe('23514');
    expect(await put('a.two', null, null)).toBe('23514');
    expect(await put('Bad Key', '1', null)).toBe('23514');
  });

  it('can be updated and deleted by the application role, but not re-keyed', async () => {
    expect(await appState(`UPDATE settings SET key = 'x.y'`)).toBe('CG002');
    expect(
      await appState(
        `UPDATE settings SET value = '"changed"', version = version + 1 WHERE key = 'ui.theme' AND branch_id IS NULL`,
      ),
    ).toBeUndefined();
    expect(await appState(`DELETE FROM settings WHERE key = 'ui.theme'`)).toBeUndefined();
  });
});

describe('audit_log is append-only', () => {
  const entry = (overrides: Record<string, unknown> = {}) => ({
    id: randomUUID(),
    actor_type: 'operator',
    actor_id: randomUUID(),
    action: 'operator.created',
    entity_type: 'operator',
    entity_id: randomUUID(),
    app: 'manager_web',
    occurred_at: now,
    ...overrides,
  });
  const insert = (c: Client, row: Record<string, unknown>) => {
    const keys = Object.keys(row);
    return c.query(
      `INSERT INTO audit_log (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row),
    );
  };

  beforeAll(async () => {
    await asApp(async (c) => {
      await insert(
        c,
        entry({ changes: { displayName: { old: 'A', new: 'B' } }, reason: 'because' }),
      );
      await insert(c, entry({ actor_type: 'system', actor_id: null }));
    });
  });

  it('accepts inserts and reads, with the defaults and the checks of the contract', async () => {
    const rows = await asApp((c) =>
      rowsOf(c, `SELECT changes FROM audit_log ORDER BY occurred_at, id`),
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(await asApp((c) => sqlStateOfFailure(insert(c, entry({ actor_type: 'robot' }))))).toBe(
      '23514',
    );
    expect(
      await asApp((c) => sqlStateOfFailure(insert(c, entry({ action: 'Operator Created' })))),
    ).toBe('23514');
    expect(await asApp((c) => sqlStateOfFailure(insert(c, entry({ app: 'toaster' }))))).toBe(
      '23514',
    );
    expect(await asApp((c) => sqlStateOfFailure(insert(c, entry({ changes: '[]' }))))).toBe(
      '23514',
    );
    expect(await asApp((c) => sqlStateOfFailure(insert(c, entry({ reason: '' }))))).toBe('23514');
    expect(
      await asApp((c) => sqlStateOfFailure(insert(c, entry({ branch_id: randomUUID() })))),
    ).toBe('23503');
  });

  const attempts = [
    ['UPDATE', `UPDATE audit_log SET reason = 'edited'`],
    ['DELETE', `DELETE FROM audit_log`],
    ['TRUNCATE', `TRUNCATE audit_log`],
    ['TRUNCATE CASCADE', `TRUNCATE audit_log CASCADE`],
    [
      'INSERT ... ON CONFLICT DO UPDATE',
      `INSERT INTO audit_log SELECT * FROM audit_log LIMIT 1 ON CONFLICT (id) DO UPDATE SET reason = 'x'`,
    ],
    [
      'a single-row UPDATE by key',
      `UPDATE audit_log SET changes = '{}' WHERE id = (SELECT id FROM audit_log LIMIT 1)`,
    ],
  ] as const;

  it.each(attempts)('refuses %s from the application role (no right)', async (_name, statement) => {
    expect(await appState(statement)).toBe('42501');
  });

  it.each(attempts)(
    'refuses %s even from the migration role, who owns the table (trigger)',
    async (name, statement) => {
      expect(await migratorState(statement)).toBe('CG001');
      expect(name).toBeTruthy();
    },
  );

  it.each([
    ['UPDATE', `UPDATE audit_log SET reason = 'edited'`],
    ['DELETE', `DELETE FROM audit_log`],
    ['TRUNCATE', `TRUNCATE audit_log`],
  ])(
    'refuses %s with session_replication_role = replica (ENABLE ALWAYS triggers)',
    async (_name, statement) => {
      const state = await asSuper(async (c) => {
        await c.query(`SET session_replication_role = replica`);
        return sqlStateOfFailure(c.query(statement));
      });
      expect(state).toBe('CG001');
    },
  );

  it('proves the replica test means something: a trigger that is only ENABLE is skipped there', async () => {
    const state = await asSuper(async (c) => {
      await c.query(`CREATE TEMP TABLE plain_guarded (id int)`);
      await c.query(
        `CREATE TRIGGER t BEFORE DELETE ON plain_guarded FOR EACH ROW EXECUTE FUNCTION club_append_only_guard()`,
      );
      await c.query(`INSERT INTO plain_guarded VALUES (1)`);
      await c.query(`SET session_replication_role = replica`);
      return sqlStateOfFailure(c.query(`DELETE FROM plain_guarded`));
    });
    expect(state).toBeUndefined();
  });

  it('shows the same error text, with the table and the operation and no row value', async () => {
    const message = await asMigrator(async (c) => {
      try {
        await c.query(`UPDATE audit_log SET reason = 'secret-value'`);
        return '';
      } catch (err) {
        return (err as Error).message;
      }
    });
    expect(message).toBe('table audit_log is append-only: UPDATE is refused');
  });

  it('keeps both triggers ENABLE ALWAYS and the application role to SELECT and INSERT', async () => {
    const triggers = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT tgname, tgenabled, tgtype & 1 AS row_level, tgtype & 2 AS before_event, tgtype & 8 AS del, tgtype & 16 AS upd, tgtype & 32 AS trunc
         FROM pg_trigger WHERE tgrelid = 'audit_log'::regclass AND NOT tgisinternal ORDER BY tgname`,
      ),
    );
    expect(triggers).toEqual([
      {
        tgname: 'audit_log_append_only_rows',
        tgenabled: 'A',
        row_level: 1,
        before_event: 2,
        del: 8,
        upd: 16,
        trunc: 0,
      },
      {
        tgname: 'audit_log_append_only_truncate',
        tgenabled: 'A',
        row_level: 0,
        before_event: 2,
        del: 0,
        upd: 0,
        trunc: 32,
      },
    ]);
    expect(
      await asSuper((c) =>
        appendOnlyViolations(c, sandbox.appRole, ['audit_log', 'outbox_events']),
      ),
    ).toEqual([]);
  });
});

describe('rights of the application role', () => {
  const EXPECTED: Record<string, string> = {
    audit_log: 'INSERT,SELECT',
    branch_pc_settings: 'INSERT,SELECT,UPDATE',
    branches: 'INSERT,SELECT,UPDATE',
    customers: 'INSERT,SELECT,UPDATE',
    devices: 'INSERT,SELECT,UPDATE',
    host_commands: 'INSERT,SELECT,UPDATE',
    host_groups: 'DELETE,INSERT,SELECT,UPDATE',
    hosts: 'DELETE,INSERT,SELECT,UPDATE',
    idempotency_keys: 'INSERT,SELECT',
    layout_items: 'DELETE,INSERT,SELECT',
    layouts: 'DELETE,INSERT,SELECT,UPDATE',
    login_attempts: 'INSERT,SELECT',
    operator_assignments: 'DELETE,INSERT,SELECT',
    operator_session_retired_tokens: 'SELECT',
    operator_sessions: 'INSERT,SELECT,UPDATE',
    operators: 'INSERT,SELECT,UPDATE',
    organization: 'INSERT,SELECT,UPDATE',
    outbox_deliveries: 'INSERT,SELECT,UPDATE',
    outbox_events: 'INSERT,SELECT',
    permission_set_items: 'DELETE,INSERT,SELECT',
    permission_sets: 'DELETE,INSERT,SELECT,UPDATE',
    schema_migrations: 'SELECT',
    session_events: 'INSERT,SELECT',
    sessions: 'INSERT,SELECT,UPDATE',
    settings: 'DELETE,INSERT,SELECT,UPDATE',
    setup_keys: 'INSERT,SELECT,UPDATE',
    stations: 'DELETE,INSERT,SELECT,UPDATE',
  };

  it('is exactly this table by table, with no TRUNCATE, TRIGGER or REFERENCES anywhere', async () => {
    const rows = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT c.relname AS table_name,
                coalesce(string_agg(p, ',' ORDER BY p) FILTER (WHERE
                  CASE WHEN p IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
                       THEN has_any_column_privilege($1, c.oid, p) ELSE has_table_privilege($1, c.oid, p) END), '') AS granted
         FROM pg_class c, unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER','REFERENCES']) AS p
         WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' GROUP BY c.relname ORDER BY 1`,
        [sandbox.appRole],
      ),
    );
    expect(Object.fromEntries(rows.map((r) => [r.table_name, r.granted]))).toEqual(EXPECTED);
  });

  it('has the sequence of the login_attempts identity and nothing else of a table in the ACL of PUBLIC', async () => {
    const rows = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT c.relname FROM pg_class c, aclexplode(c.relacl) a
         WHERE c.relnamespace = 'public'::regnamespace AND a.grantee = 0`,
      ),
    );
    expect(rows).toEqual([]);
  });

  it('cannot run the helpers and trigger functions, and may run only the functions meant for it', async () => {
    const rows = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT p.proname, has_function_privilege($1, p.oid, 'EXECUTE') AS app, has_function_privilege('public', p.oid, 'EXECUTE') AS everyone
         FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`,
        [sandbox.appRole],
      ),
    );
    const callable = [
      'club_audit_changes_ok',
      'club_audit_changes_ok_2',
      'club_audit_changes_ok_3',
      'purge_idempotency_keys',
      'purge_login_attempts',
      'purge_outbox_2',
      'purge_session_history',
    ];
    expect(rows.filter((r) => r.app === true).map((r) => r.proname)).toEqual(callable);
    expect(rows.filter((r) => r.everyone === true)).toEqual([]);
    expect(rows.map((r) => r.proname)).toEqual([
      'club_app_allow_function',
      'club_app_lock_function',
      'club_app_privileges',
      'club_app_schema_usage',
      'club_app_update_columns',
      'club_append_only',
      'club_append_only_guard',
      'club_assignment_guard',
      'club_audit_changes_ok',
      'club_audit_changes_ok_2',
      'club_audit_changes_ok_3',
      'club_immutable_columns_guard',
      'club_map_customer_signal',
      'club_map_device_signal',
      'club_map_host_signal',
      'club_map_session_signal',
      'club_map_station_signal',
      'club_operator_guard',
      'club_operator_revoke_sessions',
      'club_outbox_delivery_guard',
      'club_session_guard',
      'club_session_operator_guard',
      'club_session_operator_lock_guard',
      'club_session_retire_token',
      'club_session_token_guard',
      'club_set_item_guard',
      'club_system_row_guard',
      'purge_idempotency_keys',
      'purge_login_attempts',
      'purge_outbox',
      'purge_outbox_2',
      'purge_session_history',
    ]);
    expect(await appState(`SELECT club_append_only('audit_log')`)).toBe('42501');
    expect(await appState(`SELECT club_app_privileges('audit_log', 'SELECT, UPDATE')`)).toBe(
      '42501',
    );
    // A trigger fires without the EXECUTE right of the role that changes the row: this write
    // reaches club_immutable_columns_guard and is refused by it, not by a missing right.
    expect(await appState(`UPDATE operators SET id = $1`, [randomUUID()])).toBe('CG002');
  });

  it('owns no object in the database', async () => {
    const [row] = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT count(*)::int AS n FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = $1)`,
        [sandbox.appRole],
      ),
    );
    expect(row).toEqual({ n: 0 });
  });
});

describe('the helpers, used by a later migration', () => {
  let later: Sandbox;
  beforeAll(async () => {
    later = await Sandbox.create();
    const dir = await later.migrationsDir({});
    await cp(defaultMigrationsDir(), dir, { recursive: true });
    // The number after the last file of the folder: later tasks add migrations of their own.
    const ledger = `${String((await readdir(dir)).length + 1).padStart(4, '0')}_ledger.sql`;
    await later.writeFiles(dir, {
      [ledger]: `
CREATE TABLE ledger_test (id uuid PRIMARY KEY, amount_minor bigint NOT NULL, note text);
CREATE TABLE plain_test (id uuid PRIMARY KEY, note text);
-- A sloppy earlier grant that the guard must take away, at table level and per column.
DO $$ BEGIN
  EXECUTE format('GRANT ALL ON ledger_test TO %I', current_setting('club.app_role'));
  EXECUTE format('GRANT UPDATE (note), REFERENCES (note) ON plain_test TO %I', current_setting('club.app_role'));
END $$;
SELECT club_append_only('public.ledger_test');
SELECT club_app_privileges('public.ledger_test', 'SELECT, INSERT');
SELECT club_app_privileges('public.plain_test', 'SELECT, INSERT, UPDATE');
SELECT club_app_lock_function('public.club_append_only_guard()'::regprocedure);
`,
    });
    expect((await later.migrate(dir)).applied).toContain(ledger);
  });
  afterAll(async () => {
    await later.destroy();
  });

  const lateApp = <T>(work: (c: Client) => Promise<T>) => later.as(later.appUrl(), work);
  const lateMigrator = <T>(work: (c: Client) => Promise<T>) => later.as(later.migratorUrl(), work);
  const id = randomUUID();

  it('leaves the application role SELECT and INSERT on the new [F] table, whatever it had before', async () => {
    const admin = await later.superClient();
    try {
      expect(await appendOnlyViolations(admin, later.appRole, ['ledger_test'])).toEqual([]);
    } finally {
      await admin.end();
    }
    await lateApp((c) => c.query(`INSERT INTO ledger_test VALUES ($1, 500, 'first')`, [id]));
  });

  it.each([
    ['UPDATE', `UPDATE ledger_test SET note = 'x'`],
    ['DELETE', `DELETE FROM ledger_test`],
    ['TRUNCATE', `TRUNCATE ledger_test`],
  ])(
    'refuses %s: no right for the application role, trigger for the owner',
    async (_name, statement) => {
      expect(await lateApp((c) => sqlStateOfFailure(c.query(statement)))).toBe('42501');
      expect(await lateMigrator((c) => sqlStateOfFailure(c.query(statement)))).toBe('CG001');
      const state = await later.as(later.superUrl(), async (c) => {
        await c.query('SET session_replication_role = replica');
        return sqlStateOfFailure(c.query(statement));
      });
      expect(state).toBe('CG001');
    },
  );

  it('does not touch a table that is not [F]: the column right of the earlier grant is kept', async () => {
    await lateApp((c) => c.query(`INSERT INTO plain_test VALUES ($1, 'a')`, [id]));
    await lateApp((c) => c.query(`UPDATE plain_test SET note = 'b'`));
    expect(await lateApp((c) => sqlStateOfFailure(c.query(`DELETE FROM plain_test`)))).toBe(
      '42501',
    );
  });

  it('refuses to grant TRUNCATE, TRIGGER or REFERENCES, and an unknown role setting', async () => {
    for (const privilege of ['TRUNCATE', 'TRIGGER', 'REFERENCES', 'ALL']) {
      const state = await lateMigrator(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(`SELECT set_config('club.app_role', $1, true)`, [later.appRole]);
          return await sqlStateOfFailure(
            c.query(`SELECT club_app_privileges('public.plain_test', 'SELECT, ${privilege}')`),
          );
        } finally {
          await c.query('ROLLBACK');
        }
      });
      expect(state).toBe('P0001');
    }
    expect(
      await lateMigrator((c) =>
        sqlStateOfFailure(c.query(`SELECT club_app_privileges('public.plain_test', 'SELECT')`)),
      ),
    ).toBe('P0001');
  });
});

describe('migration runner with the foundation', () => {
  it('is idempotent: a second run applies nothing, and an edited 0002 is refused', async () => {
    const again = await sandbox.migrate(defaultMigrationsDir());
    expect(again).toEqual({
      applied: [],
      alreadyApplied: (await loadMigrationFiles(defaultMigrationsDir())).length,
    });
    const dir = await sandbox.migrationsDir({});
    await cp(defaultMigrationsDir(), dir, { recursive: true });
    const files = await readdir(dir);
    expect(files).toContain('0002_foundation.sql');
    const original = await loadMigrationFiles(dir);
    await sandbox.writeFiles(dir, {
      '0002_foundation.sql': `${original[1]?.sql ?? ''}\n-- edited`,
    });
    await expect(sandbox.migrate(dir)).rejects.toMatchObject({ code: 'checksum_mismatch' });
  });

  it('refuses to run when the application role is not known, instead of granting nothing', async () => {
    const empty = await Sandbox.create();
    try {
      await expect(
        migrate({ url: new Secret(empty.migratorUrl()), dir: defaultMigrationsDir() }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof MigrationError && /application role is not known/.test(err.message),
      );
      const admin = await empty.superClient();
      try {
        const [row] = await rowsOf(
          admin,
          `SELECT count(*)::int AS n FROM pg_class WHERE relname = 'audit_log'`,
        );
        expect(row).toEqual({ n: 0 });
      } finally {
        await admin.end();
      }
    } finally {
      await empty.destroy();
    }
  });
});

describe('start-up check of the append-only tables', () => {
  let tamper: Sandbox;
  beforeAll(async () => {
    tamper = await Sandbox.create();
    await tamper.migrate(defaultMigrationsDir());
  });
  afterAll(async () => {
    await tamper.destroy();
  });

  const verdict = async () => {
    const files = await loadMigrationFiles(defaultMigrationsDir());
    return tamper.as(tamper.appUrl(), async (c) => {
      try {
        await assertReadyForService(c, files);
        return 'ready';
      } catch (err) {
        expect(err).toBeInstanceOf(DatabaseStartupError);
        return (err as DatabaseStartupError).code;
      }
    });
  };
  const asMigratorOfTamper = <T>(work: (c: Client) => Promise<T>) =>
    tamper.as(tamper.migratorUrl(), work);

  it('is registered for audit_log and session_events, and the database passes', async () => {
    expect(APPEND_ONLY_REGISTRY.flatMap((r) => r.tables)).toEqual(['audit_log', 'session_events']);
    expect(await verdict()).toBe('ready');
  });

  it.each([
    [
      'the row trigger is disabled',
      'ALTER TABLE audit_log DISABLE TRIGGER audit_log_append_only_rows',
      'ALTER TABLE audit_log ENABLE ALWAYS TRIGGER audit_log_append_only_rows',
    ],
    [
      'the truncate trigger is disabled',
      'ALTER TABLE audit_log DISABLE TRIGGER audit_log_append_only_truncate',
      'ALTER TABLE audit_log ENABLE ALWAYS TRIGGER audit_log_append_only_truncate',
    ],
    [
      'the row trigger is only ENABLE (skipped in replica mode)',
      'ALTER TABLE audit_log ENABLE TRIGGER audit_log_append_only_rows',
      'ALTER TABLE audit_log ENABLE ALWAYS TRIGGER audit_log_append_only_rows',
    ],
    [
      'the row trigger is ENABLE REPLICA',
      'ALTER TABLE audit_log ENABLE REPLICA TRIGGER audit_log_append_only_rows',
      'ALTER TABLE audit_log ENABLE ALWAYS TRIGGER audit_log_append_only_rows',
    ],
    [
      'the application role gets UPDATE',
      `GRANT UPDATE ON audit_log TO ${'%APP%'}`,
      `REVOKE UPDATE ON audit_log FROM ${'%APP%'}`,
    ],
    [
      'the application role gets DELETE',
      `GRANT DELETE ON audit_log TO ${'%APP%'}`,
      `REVOKE DELETE ON audit_log FROM ${'%APP%'}`,
    ],
    [
      'the application role gets TRUNCATE',
      `GRANT TRUNCATE ON audit_log TO ${'%APP%'}`,
      `REVOKE TRUNCATE ON audit_log FROM ${'%APP%'}`,
    ],
    [
      'the application role gets UPDATE on one column',
      `GRANT UPDATE (reason) ON audit_log TO ${'%APP%'}`,
      `REVOKE UPDATE ON audit_log FROM ${'%APP%'}`,
    ],
    [
      'PUBLIC gets DELETE',
      `GRANT DELETE ON audit_log TO PUBLIC`,
      `REVOKE DELETE ON audit_log FROM PUBLIC`,
    ],
  ])('refuses to start when %s', async (_name, breakIt, fixIt) => {
    const sub = (s: string) => s.replace('%APP%', tamper.appRole);
    await asMigratorOfTamper((c) => c.query(sub(breakIt)));
    try {
      expect(await verdict()).toBe('append_only_unprotected');
    } finally {
      await asMigratorOfTamper((c) => c.query(sub(fixIt)));
    }
    expect(await verdict()).toBe('ready');
  });

  it('refuses to start when a trigger is dropped, and when the table is gone', async () => {
    await asMigratorOfTamper((c) =>
      c.query('DROP TRIGGER audit_log_append_only_truncate ON audit_log'),
    );
    expect(await verdict()).toBe('append_only_unprotected');
    await asMigratorOfTamper((c) => c.query('DROP TABLE audit_log'));
    expect(await verdict()).toBe('append_only_unprotected');
  });
});

describe('Drizzle schema and database match', () => {
  const inRolledBackTransaction = async (statements: string[]) =>
    asMigrator(async (c) => {
      await c.query('BEGIN');
      try {
        for (const statement of statements) await c.query(statement);
        return await checkSchema(c);
      } finally {
        await c.query('ROLLBACK');
      }
    });

  it('match on a fresh database with the real migrations', async () => {
    expect(await asApp((c) => checkSchema(c))).toEqual([]);
    expect(await asMigrator((c) => checkSchema(c))).toEqual([]);
  });

  it('covers every table, column, key and index: the model is not empty', async () => {
    const model = await asApp((c) => introspectDatabase(c));
    expect(Object.keys(model)).toHaveLength(26);
    expect(model.audit_log?.indexes.audit_log_recent_idx?.keys).toEqual([
      'occurred_at DESC',
      'id DESC',
    ]);
    expect(model.operator_assignments?.indexes.operator_assignments_unique).toMatchObject({
      unique: true,
      nullsNotDistinct: true,
    });
    expect(model.organization?.indexes.organization_single_row).toMatchObject({
      unique: true,
      keys: ['(expr)'],
    });
    expect(model.login_attempts?.columns.id).toMatchObject({ type: 'bigint', identity: true });
    expect(model.organization?.columns.currency).toMatchObject({
      type: 'character(3)',
      default: 'PHP',
    });
    expect(model.settings?.columns.encrypted_value).toMatchObject({
      type: 'bytea',
      notNull: false,
    });
    expect(model.operator_session_retired_tokens?.foreignKeys).toEqual([
      {
        columns: ['session_id'],
        refTable: 'operator_sessions',
        refColumns: ['id'],
        onDelete: 'cascade',
      },
    ]);
    expect(model.outbox_deliveries?.indexes.outbox_deliveries_due_idx?.partial).toBe(true);
    expect(model.organization?.checks).toContain('organization_currency_check');
  });

  it.each([
    [
      'a column is added to the database',
      ['ALTER TABLE settings ADD COLUMN extra integer'],
      /settings\.extra: in the database, not in the Drizzle schema/,
    ],
    [
      'a column is dropped from the database',
      ['ALTER TABLE branches DROP COLUMN name CASCADE'],
      /branches\.name: in the Drizzle schema, not in the database/,
    ],
    [
      'a column is retyped in the database',
      ['ALTER TABLE branches ALTER COLUMN name TYPE varchar(100)'],
      /branches\.name: type is text in Drizzle, character varying\(100\) in the database/,
    ],
    [
      'a column loses NOT NULL in the database',
      ['ALTER TABLE branches ALTER COLUMN name DROP NOT NULL'],
      /branches\.name: NOT NULL is true in Drizzle, false in the database/,
    ],
    [
      'a default is dropped in the database',
      ['ALTER TABLE branches ALTER COLUMN status DROP DEFAULT'],
      /branches\.status: default is active in Drizzle, none in the database/,
    ],
    [
      'an index is dropped in the database',
      ['DROP INDEX operators_username_lower_key'],
      /operators: index operators_username_lower_key is in Drizzle, not in the database/,
    ],
    [
      'a unique index becomes plain in the database',
      [
        'DROP INDEX branches_code_lower_key',
        'CREATE INDEX branches_code_lower_key ON branches (lower(code))',
      ],
      /branches: index branches_code_lower_key is unique \(\(expr\)\) in Drizzle, \(\(expr\)\) in the database/,
    ],
    [
      'a check constraint is dropped in the database',
      ['ALTER TABLE organization DROP CONSTRAINT organization_currency_check'],
      /organization: check organization_currency_check is in Drizzle, not in the database/,
    ],
    [
      'a foreign key is dropped in the database',
      ['ALTER TABLE operator_assignments DROP CONSTRAINT operator_assignments_branch_id_fkey'],
      /operator_assignments: foreign key \(branch_id\) -> branches\(id\) on delete no action is in Drizzle, not in the database/,
    ],
    [
      'a table exists only in the database',
      ['CREATE TABLE stray (id int)'],
      /table stray: in the database, not in the Drizzle schema/,
    ],
    [
      'a table is missing in the database',
      ['DROP TABLE settings'],
      /table settings: in the Drizzle schema, not in the database/,
    ],
  ])('fails when %s', async (_name, statements, expected) => {
    const problems = await inRolledBackTransaction(statements);
    expect(problems.some((p) => expected.test(p))).toBe(true);
  });

  it('fails when the Drizzle side drifts: a column added, removed or retyped there', async () => {
    const { pgTable, text, uuid, integer, unique } = await import('drizzle-orm/pg-core');
    const actual = await asApp((c) => introspectDatabase(c));
    const expected = describeDrizzle(schemaTables);
    expect(compareSchemas(expected, actual)).toEqual([]);

    // The table of schema/organization.ts, with a column added.
    const withExtra = pgTable('branches', {
      id: uuid('id').primaryKey(),
      code: text('code').notNull(),
      name: text('name').notNull(),
      status: text('status').notNull().default('active'),
      version: integer('version').notNull().default(1),
      nickname: text('nickname'),
    });
    const added = compareSchemas({ ...expected, ...describeDrizzle([withExtra]) }, actual);
    expect(added).toContain('branches.nickname: in the Drizzle schema, not in the database');

    const withoutVersion = pgTable('branches', {
      id: uuid('id').primaryKey(),
      code: text('code').notNull(),
      name: text('name').notNull(),
      status: text('status').notNull().default('active'),
    });
    expect(compareSchemas({ ...expected, ...describeDrizzle([withoutVersion]) }, actual)).toContain(
      'branches.version: in the database, not in the Drizzle schema',
    );

    const retyped = pgTable('branches', {
      id: uuid('id').primaryKey(),
      code: text('code').notNull(),
      name: text('name').notNull(),
      status: text('status').notNull().default('active'),
      version: text('version').notNull().default('1'),
    });
    expect(compareSchemas({ ...expected, ...describeDrizzle([retyped]) }, actual)).toContain(
      'branches.version: type is text in Drizzle, integer in the database',
    );

    const looseUnique = pgTable('settings_probe', { a: uuid('a'), b: text('b') }, (t) => [
      unique('settings_probe_key').on(t.a, t.b),
    ]);
    expect(compareSchemas({ ...expected, ...describeDrizzle([looseUnique]) }, actual)).toContain(
      'table settings_probe: in the Drizzle schema, not in the database',
    );
  });
});
