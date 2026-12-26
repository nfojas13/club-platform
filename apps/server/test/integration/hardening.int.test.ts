import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { cp, readdir } from 'node:fs/promises';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { DatabaseStartupError } from '../../src/db/errors.js';
import { APPEND_ONLY_GUARD_SOURCE_SHA256, APPEND_ONLY_REGISTRY } from '../../src/db/guards.js';
import { loadMigrationFiles, parseMigrationFiles } from '../../src/db/migrations/files.js';
import { checkSchema } from '../../src/db/schema/compare.js';
import { assertReadyForService } from '../../src/db/startup-check.js';
import { appendOnlyViolations } from './invariants.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

/**
 * Migration 0003 (hardening after the security audit and code review): the deeper guard checks,
 * the session and operator triggers, the permission-set rules, the purge functions, the CHECKs.
 * Everything runs as the real roles through the published port.
 */

const now = '2026-12-21T10:00:00Z';
const later = '2026-12-22T10:00:00Z';
const argon = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';
const token = () => randomBytes(32).toString('hex');

let sandbox: Sandbox;
let asApp: <T>(work: (c: Client) => Promise<T>) => Promise<T>;
let asMigrator: <T>(work: (c: Client) => Promise<T>) => Promise<T>;
let asSuper: <T>(work: (c: Client) => Promise<T>) => Promise<T>;

beforeAll(async () => {
  sandbox = await Sandbox.create();
  asApp = (work) => sandbox.as(sandbox.appUrl(), work);
  asMigrator = (work) => sandbox.as(sandbox.migratorUrl(), work);
  asSuper = (work) => sandbox.as(sandbox.superUrl(), work);
  await sandbox.migrate(defaultMigrationsDir());
});
afterAll(async () => {
  await sandbox.destroy();
});

const appState = (text: string, values?: unknown[]) =>
  asApp((c) => sqlStateOfFailure(c.query(text, values)));
const migratorState = (text: string, values?: unknown[]) =>
  asMigrator((c) => sqlStateOfFailure(c.query(text, values)));

async function operator(c: Client, overrides: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID();
  const row = {
    id,
    username: `u${randomBytes(5).toString('hex')}`,
    display_name: 'Operator',
    password_hash: argon,
    ...overrides,
  };
  const keys = Object.keys(row);
  await c.query(
    `INSERT INTO operators (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(row),
  );
  return id;
}

async function session(c: Client, operatorId: string): Promise<{ id: string; hash: string }> {
  const id = randomUUID();
  const hash = token();
  await c.query(
    `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at, last_used_at, expires_at, absolute_expires_at)
     VALUES ($1, $2, 'manager_web', $3, $4, $4, $5, '2027-01-20T10:00:00Z')`,
    [id, operatorId, hash, now, later],
  );
  return { id, hash };
}

const sessionRow = async (c: Client, id: string) =>
  (
    await rowsOf(
      c,
      `SELECT revoked_at IS NOT NULL AS revoked, revoked_reason FROM operator_sessions WHERE id = $1`,
      [id],
    )
  )[0];

// ---------------------------------------------------------------------------------------------
describe('F1: the guard is checked deeply', () => {
  it('has the source hash that the start-up check expects, and the registry covers every guarded table', async () => {
    const [fn] = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT prosrc, prosecdef, proconfig::text AS config, (SELECT lanname FROM pg_language WHERE oid = prolang) AS lang
         FROM pg_proc WHERE oid = 'public.club_append_only_guard'::regproc`,
      ),
    );
    expect(createHash('sha256').update(String(fn?.prosrc), 'utf8').digest('hex')).toBe(
      APPEND_ONLY_GUARD_SOURCE_SHA256,
    );
    expect(fn).toMatchObject({
      prosecdef: false,
      config: '{search_path=pg_catalog}',
      lang: 'plpgsql',
    });
    const guarded = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT DISTINCT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
         WHERE t.tgfoid = 'public.club_append_only_guard'::regproc AND NOT t.tgisinternal ORDER BY 1`,
      ),
    );
    expect(guarded.map((r) => r.relname)).toEqual(
      APPEND_ONLY_REGISTRY.flatMap((r) => r.tables).sort(),
    );
  });

  describe('start-up check', () => {
    let tamper: Sandbox;
    let original = '';
    beforeAll(async () => {
      tamper = await Sandbox.create();
      await tamper.migrate(defaultMigrationsDir());
      const admin = await tamper.superClient();
      try {
        original = String(
          (
            await rowsOf(
              admin,
              `SELECT pg_get_functiondef('public.club_append_only_guard'::regproc) AS d`,
            )
          )[0]?.d,
        );
      } finally {
        await admin.end();
      }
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
    const run = (statements: string[]) =>
      tamper.as(tamper.migratorUrl(), async (c) => {
        for (const statement of statements) await c.query(statement);
      });

    it('passes on the untouched database', async () => {
      expect(await verdict()).toBe('ready');
    });

    it.each([
      [
        'the guard function is replaced by one that raises nothing',
        [
          `CREATE OR REPLACE FUNCTION club_append_only_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$ BEGIN RETURN NULL; END $$`,
        ],
      ],
      [
        'the guard function is replaced by the same text with one more space',
        [
          `CREATE OR REPLACE FUNCTION club_append_only_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$ BEGIN RAISE EXCEPTION 'x' USING ERRCODE = 'CG001'; RETURN NULL;  END $$`,
        ],
      ],
      [
        'the guard function becomes SECURITY DEFINER',
        ['ALTER FUNCTION club_append_only_guard() SECURITY DEFINER'],
      ],
      [
        'the guard function gets another search_path',
        ['ALTER FUNCTION club_append_only_guard() SET search_path = public'],
      ],
      [
        'the guard function loses its search_path',
        ['ALTER FUNCTION club_append_only_guard() RESET search_path'],
      ],
      [
        'the table is swapped for a view',
        [
          'ALTER TABLE audit_log RENAME TO audit_log_real',
          'CREATE VIEW audit_log AS SELECT * FROM audit_log_real',
        ],
      ],
      [
        'a rewrite rule is added',
        ['CREATE RULE nothing AS ON DELETE TO audit_log DO INSTEAD NOTHING'],
      ],
      ['a child table inherits from it', ['CREATE TABLE audit_child () INHERITS (audit_log)']],
      [
        'another trigger is added',
        [
          'CREATE TRIGGER extra BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION club_set_item_guard()',
        ],
      ],
    ])('refuses to start when %s', async (_name, statements) => {
      await run(statements);
      try {
        expect(await verdict()).toBe('append_only_unprotected');
      } finally {
        // Put everything back with the migration role, then prove the check passes again.
        const admin = await tamper.superClient();
        try {
          await admin.query('DROP TABLE IF EXISTS audit_child');
          if (
            (
              await rowsOf(
                admin,
                `SELECT relkind FROM pg_class WHERE oid = 'public.audit_log'::regclass`,
              )
            )[0]?.relkind === 'v'
          ) {
            await admin.query('DROP VIEW audit_log');
          }
          const renamed = (
            await rowsOf(admin, `SELECT to_regclass('audit_log_real') IS NOT NULL AS yes`)
          )[0];
          if (renamed?.yes === true)
            await admin.query('ALTER TABLE audit_log_real RENAME TO audit_log');
          await admin.query('DROP RULE IF EXISTS nothing ON audit_log');
          await admin.query('DROP TRIGGER IF EXISTS extra ON audit_log');
          await admin.query(original);
          await admin.query(
            'ALTER FUNCTION club_append_only_guard() OWNER TO ' + tamper.migratorRole,
          );
        } finally {
          await admin.end();
        }
      }
      expect(await verdict()).toBe('ready');
    });

    it('does not see what only the schema check sees: a dropped column (documented limit)', async () => {
      await run(['ALTER TABLE audit_log DROP COLUMN reason']);
      expect(await verdict()).toBe('ready');
      const problems = await tamper.as(tamper.migratorUrl(), (c) => checkSchema(c));
      expect(problems).toContain('audit_log.reason: in the Drizzle schema, not in the database');
    });
  });

  it('refuses, in the helper, UPDATE and DELETE for a table that has the guard', async () => {
    for (const privilege of ['UPDATE', 'DELETE']) {
      const state = await asMigrator(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(`SELECT set_config('club.app_role', $1, true)`, [sandbox.appRole]);
          return await sqlStateOfFailure(
            c.query(
              `SELECT club_app_privileges('public.audit_log', 'SELECT, INSERT, ${privilege}')`,
            ),
          );
        } finally {
          await c.query('ROLLBACK');
        }
      });
      expect(state).toBe('CG001');
    }
    expect(await asSuper((c) => appendOnlyViolations(c, sandbox.appRole, ['audit_log']))).toEqual(
      [],
    );
  });

  it('refuses at the lint a migration that weakens a registered table or guard function', () => {
    const attempt = (sql: string) => () => parseMigrationFiles([{ filename: '0001_x.sql', sql }]);
    expect(attempt('UPDATE audit_log SET reason = NULL;')).toThrow(/audit_log/);
    expect(attempt('ALTER TABLE audit_log DROP COLUMN reason;')).toThrow(/audit_log/);
    expect(attempt('ALTER TABLE audit_log ADD COLUMN extra int;')).not.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
describe('F2: sessions', () => {
  it('files a rotated token in the retired table by itself, and the application role cannot', async () => {
    const [operatorId] = await asApp(async (c) => [await operator(c)]);
    const s = await asApp((c) => session(c, operatorId));
    const next = token();
    const third = token();
    await asApp(async (c) => {
      const rotate = (from: string, to: string) =>
        c.query(
          `UPDATE operator_sessions SET refresh_token_hash = $2, last_used_at = $3, expires_at = $4
           WHERE refresh_token_hash = $1 AND revoked_at IS NULL`,
          [from, to, later, '2026-12-29T10:00:00Z'],
        );
      expect((await rotate(s.hash, next)).rowCount).toBe(1);
      expect((await rotate(next, third)).rowCount).toBe(1);
      expect((await rotate(s.hash, token())).rowCount).toBe(0);
      const retired = await rowsOf(
        c,
        `SELECT token_hash FROM operator_session_retired_tokens WHERE session_id = $1 ORDER BY retired_at, token_hash`,
        [s.id],
      );
      expect(retired.map((r) => r.token_hash).sort()).toEqual([s.hash, next].sort());
    });
    expect(
      await appState(
        `INSERT INTO operator_session_retired_tokens (token_hash, session_id) VALUES ($1, $2)`,
        [token(), s.id],
      ),
    ).toBe('42501');
    // An update that does not change the token files nothing.
    await asApp((c) =>
      c.query(`UPDATE operator_sessions SET password_change_failures = 1 WHERE id = $1`, [s.id]),
    );
    const [count] = await asApp((c) =>
      rowsOf(
        c,
        `SELECT count(*)::int AS n FROM operator_session_retired_tokens WHERE session_id = $1`,
        [s.id],
      ),
    );
    expect(count).toEqual({ n: 2 });
  });

  it('keeps a revoked session revoked, with its reason and its token', async () => {
    const operatorId = await asApp((c) => operator(c));
    const s = await asApp((c) => session(c, operatorId));
    await asApp((c) =>
      c.query(
        `UPDATE operator_sessions SET revoked_at = $2, revoked_reason = 'signed_out' WHERE id = $1`,
        [s.id, later],
      ),
    );
    for (const change of [
      `revoked_at = NULL, revoked_reason = NULL`,
      `revoked_reason = 'other'`,
      `revoked_at = '2026-12-23T00:00:00Z'`,
      `refresh_token_hash = '${token()}'`,
    ]) {
      expect(await appState(`UPDATE operator_sessions SET ${change} WHERE id = $1`, [s.id])).toBe(
        'CG004',
      );
      expect(
        await migratorState(`UPDATE operator_sessions SET ${change} WHERE id = $1`, [s.id]),
      ).toBe('CG004');
    }
  });

  it('never moves the use time or the idle expiry backwards, or changes the absolute expiry', async () => {
    const operatorId = await asApp((c) => operator(c));
    const s = await asApp((c) => session(c, operatorId));
    expect(
      await appState(`UPDATE operator_sessions SET last_used_at = $2 WHERE id = $1`, [
        s.id,
        '2026-12-21T09:00:00Z',
      ]),
    ).toBe('CG004');
    expect(
      await appState(
        `UPDATE operator_sessions SET last_used_at = $2, expires_at = $3 WHERE id = $1`,
        [s.id, '2026-12-21T11:00:00Z', '2026-12-21T12:00:00Z'],
      ),
    ).toBe('CG004');
    expect(
      await appState(
        `UPDATE operator_sessions SET absolute_expires_at = '2027-03-01T00:00:00Z' WHERE id = $1`,
        [s.id],
      ),
    ).toBe('CG002');
    expect(
      await appState(
        `UPDATE operator_sessions SET last_used_at = $2, expires_at = $3 WHERE id = $1`,
        [s.id, '2026-12-21T11:00:00Z', '2026-12-29T00:00:00Z'],
      ),
    ).toBeUndefined();
  });
});

describe('F2: operators', () => {
  const version = (c: Client, id: string) =>
    rowsOf(c, `SELECT auth_version, status FROM operators WHERE id = $1`, [id]);

  it('raises auth_version by itself when the password, PIN, status or forced change changes, and never lowers it', async () => {
    const id = await asApp((c) => operator(c));
    const bump = async (change: string) => {
      const before = Number((await asApp((c) => version(c, id)))[0]?.auth_version);
      await asApp((c) => c.query(`UPDATE operators SET ${change} WHERE id = $1`, [id]));
      return Number((await asApp((c) => version(c, id)))[0]?.auth_version) - before;
    };
    expect(await bump(`password_hash = '${argon}x'`)).toBe(1);
    expect(await bump(`pin_hash = '${argon}y'`)).toBe(1);
    expect(await bump(`must_change_password = false`)).toBe(1);
    expect(await bump(`status = 'disabled'`)).toBe(1);
    expect(await bump(`status = 'active'`)).toBe(1);
    expect(await bump(`display_name = 'Renamed', version = 2`)).toBe(0);
    expect(await bump(`password_hash = '${argon}z', auth_version = auth_version + 5`)).toBe(5);
    expect(await appState(`UPDATE operators SET auth_version = 1 WHERE id = $1`, [id])).toBe(
      'CG004',
    );
    expect(await migratorState(`UPDATE operators SET auth_version = 1 WHERE id = $1`, [id])).toBe(
      'CG004',
    );
  });

  it('ends every live session when the operator is disabled, and enabling does not bring them back', async () => {
    const id = await asApp((c) => operator(c));
    const [a, b, done] = await asApp(async (c) => [
      await session(c, id),
      await session(c, id),
      await session(c, id),
    ]);
    await asApp((c) =>
      c.query(
        `UPDATE operator_sessions SET revoked_at = $2, revoked_reason = 'signed_out' WHERE id = $1`,
        [done?.id, now],
      ),
    );
    await asApp((c) => c.query(`UPDATE operators SET status = 'disabled' WHERE id = $1`, [id]));
    expect(await asApp((c) => sessionRow(c, a?.id))).toEqual({
      revoked: true,
      revoked_reason: 'disabled',
    });
    expect(await asApp((c) => sessionRow(c, b?.id))).toEqual({
      revoked: true,
      revoked_reason: 'disabled',
    });
    expect(await asApp((c) => sessionRow(c, done?.id))).toEqual({
      revoked: true,
      revoked_reason: 'signed_out',
    });
    await asApp((c) => c.query(`UPDATE operators SET status = 'active' WHERE id = $1`, [id]));
    expect(await asApp((c) => sessionRow(c, a?.id))).toEqual({
      revoked: true,
      revoked_reason: 'disabled',
    });
  });

  it('ends all sessions on a reset, and all but the named one when a session changes its own password', async () => {
    const id = await asApp((c) => operator(c));
    const [mine, other] = await asApp(async (c) => [await session(c, id), await session(c, id)]);
    await asApp(async (c) => {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('club.keep_session', $1, true)`, [mine?.id]);
      await c.query(
        `UPDATE operators SET password_hash = '${argon}new1', must_change_password = false WHERE id = $1`,
        [id],
      );
      await c.query('COMMIT');
    });
    expect(await asApp((c) => sessionRow(c, mine?.id))).toEqual({
      revoked: false,
      revoked_reason: null,
    });
    expect(await asApp((c) => sessionRow(c, other?.id))).toEqual({
      revoked: true,
      revoked_reason: 'password_changed',
    });
    // The setting does not outlive its transaction: the next change is a reset.
    await asApp((c) =>
      c.query(`UPDATE operators SET password_hash = '${argon}new2' WHERE id = $1`, [id]),
    );
    expect(await asApp((c) => sessionRow(c, mine?.id))).toEqual({
      revoked: true,
      revoked_reason: 'password_reset',
    });
  });

  it('does not end sessions for a change that is neither disabling nor a new password', async () => {
    const id = await asApp((c) => operator(c));
    const s = await asApp((c) => session(c, id));
    await asApp((c) =>
      c.query(
        `UPDATE operators SET display_name = 'New Name', version = 2, must_change_password = false WHERE id = $1`,
        [id],
      ),
    );
    expect(await asApp((c) => sessionRow(c, s.id))).toEqual({
      revoked: false,
      revoked_reason: null,
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('F3: permission sets', () => {
  it('assigns the Owner set for all branches only, and no set with a system key has items', async () => {
    const [operatorId, branchId] = await asApp(async (c) => {
      const b = randomUUID();
      await c.query(`INSERT INTO branches (id, code, name) VALUES ($1, $2, 'B')`, [
        b,
        `H${randomBytes(3).toString('hex').toUpperCase()}`,
      ]);
      return [await operator(c), b];
    });
    const owner = (
      await asApp((c) => rowsOf(c, `SELECT id FROM permission_sets WHERE system_key = 'owner'`))
    )[0]?.id;
    const assign = (set: unknown, branch: string | null) =>
      appState(
        `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id) VALUES ($1, $2, $3, $4)`,
        [randomUUID(), operatorId, set, branch],
      );
    expect(await assign(owner, branchId)).toBe('CG005');
    expect(await assign(owner, null)).toBeUndefined();
    const plain = randomUUID();
    await asApp((c) =>
      c.query(`INSERT INTO permission_sets (id, name) VALUES ($1, 'Branch Manager')`, [plain]),
    );
    expect(await assign(plain, branchId)).toBeUndefined();
    expect(
      await appState(`INSERT INTO permission_set_items VALUES ($1, 'hosts.view')`, [owner]),
    ).toBe('CG005');
    expect(
      await migratorState(`INSERT INTO permission_set_items VALUES ($1, 'hosts.view')`, [owner]),
    ).toBe('CG005');
    expect(
      await appState(`INSERT INTO permission_set_items VALUES ($1, 'hosts.view')`, [plain]),
    ).toBeUndefined();
  });

  it('allows only known system keys', async () => {
    expect(
      await appState(
        `INSERT INTO permission_sets (id, name, system_key) VALUES ($1, 'Boss', 'boss')`,
        [randomUUID()],
      ),
    ).toBe('23514');
  });
});

// ---------------------------------------------------------------------------------------------
describe('F5: purge functions', () => {
  const attempt = (hash: string, days: number) =>
    asApp((c) =>
      c.query(
        `INSERT INTO login_attempts (identifier_hash, ip, succeeded, attempted_at) VALUES ($1, '203.0.113.9', false, now() - make_interval(days => $2))`,
        [hash, days],
      ),
    );

  it('purges login attempts older than 90 days only, whatever retention is asked for', async () => {
    const mark = token();
    await attempt(mark, 120);
    await attempt(mark, 91);
    await attempt(mark, 89);
    await attempt(mark, 1);
    const removed = await asApp(async (c) =>
      Number((await rowsOf(c, `SELECT purge_login_attempts(interval '0 days') AS n`))[0]?.n),
    );
    expect(removed).toBeGreaterThanOrEqual(2);
    const left = await asApp((c) =>
      rowsOf(c, `SELECT count(*)::int AS n FROM login_attempts WHERE identifier_hash = $1`, [mark]),
    );
    expect(left).toEqual([{ n: 2 }]);
    expect(
      await asApp(async (c) =>
        Number((await rowsOf(c, `SELECT purge_login_attempts(interval '-5 days') AS n`))[0]?.n),
      ),
    ).toBe(0);
    expect(
      await asApp(async (c) =>
        Number((await rowsOf(c, `SELECT purge_login_attempts(interval '365 days') AS n`))[0]?.n),
      ),
    ).toBe(0);
  });

  it('purges idempotency keys older than 24 hours only', async () => {
    const scope = `operator:purge:${randomUUID()}`;
    await asApp(async (c) => {
      for (const [name, hours] of [
        ['old', 30],
        ['recent', 23],
      ] as const) {
        await c.query(
          `INSERT INTO idempotency_keys (scope, key, request_hash, response_status, response_body, created_at)
           VALUES ($1, $2, $3, 200, '{}', now() - make_interval(hours => $4))`,
          [scope, name, token(), hours],
        );
      }
    });
    await asApp((c) => c.query(`SELECT purge_idempotency_keys(interval '0 hours')`));
    const left = await asApp((c) =>
      rowsOf(c, `SELECT key FROM idempotency_keys WHERE scope = $1`, [scope]),
    );
    expect(left).toEqual([{ key: 'recent' }]);
  });

  it('is the only way to delete: no DELETE right, and the functions are fixed SECURITY DEFINER', async () => {
    expect(await appState(`DELETE FROM login_attempts`)).toBe('42501');
    expect(await appState(`DELETE FROM idempotency_keys`)).toBe('42501');
    const rows = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT proname, prosecdef, proconfig::text AS config, has_function_privilege('public', oid, 'EXECUTE') AS everyone, has_function_privilege($1, oid, 'EXECUTE') AS app
                 FROM pg_proc WHERE proname LIKE 'purge\\_%' ORDER BY 1`,
        [sandbox.appRole],
      ),
    );
    expect(rows).toEqual([
      {
        proname: 'purge_idempotency_keys',
        prosecdef: true,
        config: '{search_path=pg_catalog}',
        everyone: false,
        app: true,
      },
      {
        proname: 'purge_login_attempts',
        prosecdef: true,
        config: '{search_path=pg_catalog}',
        everyone: false,
        app: true,
      },
      {
        proname: 'purge_outbox',
        prosecdef: true,
        config: '{search_path=pg_catalog}',
        everyone: false,
        app: false,
      },
      {
        proname: 'purge_outbox_2',
        prosecdef: true,
        config: '{search_path=pg_catalog}',
        everyone: false,
        app: true,
      },
      {
        proname: 'purge_session_history',
        prosecdef: true,
        config: '{search_path=pg_catalog}',
        everyone: false,
        app: true,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
describe('F6: CHECKs against secrets and size', () => {
  const audit = (changes: unknown) =>
    appState(
      `INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, app, changes, occurred_at) VALUES ($1, 'system', 'a.b', 'x', $2, 'server', $3::jsonb, $4)`,
      [randomUUID(), randomUUID(), JSON.stringify(changes), now],
    );

  it.each([
    'password',
    'newPassword',
    'passwordHash',
    'password_hash',
    'PIN',
    'pinHash',
    'refreshToken',
    'access_token',
    'secret',
    'clientSecret',
    'apiKey',
    'hmac',
  ])('refuses the audit changes key %s', async (key) => {
    expect(await audit({ [key]: { old: 'a', new: 'b' } })).toBe('23514');
  });

  it.each(['displayName', 'status', 'mustChangeBy', 'shipping', 'permissions', 'branchId'])(
    'allows the audit changes key %s',
    async (key) => {
      expect(await audit({ [key]: { old: 'a', new: 'b' } })).toBeUndefined();
    },
  );

  it('looks at nested keys too (since migration 0004; see hardening2.int.test.ts)', async () => {
    expect(await audit({ displayName: { password: 'x' } })).toBe('23514');
    expect(await audit({})).toBeUndefined();
  });

  it('keeps settings with a secret-like key encrypted', async () => {
    const put = (key: string, value: string | null, secret: Buffer | null) =>
      appState(
        `INSERT INTO settings (id, key, value, encrypted_value) VALUES ($1, $2, $3::jsonb, $4)`,
        [randomUUID(), key, value, secret],
      );
    for (const key of ['payments.api_key', 'mail.password', 'auth.signing_key', 'webhook.secret']) {
      expect(await put(key, '"x"', null)).toBe('23514');
      expect(await put(`${key}.enc`, null, Buffer.from([1]))).toBeUndefined();
    }
    expect(await put('ui.language', '"fil"', null)).toBeUndefined();
  });

  it('caps a stored idempotency response at 256 kB', async () => {
    const put = (size: number) =>
      appState(
        `INSERT INTO idempotency_keys (scope, key, request_hash, response_status, response_body) VALUES ($1, $2, $3, 200, $4::jsonb)`,
        [`operator:size:${randomUUID()}`, 'k', token(), JSON.stringify({ data: 'x'.repeat(size) })],
      );
    expect(await put(1000)).toBeUndefined();
    expect(await put(300_000)).toBe('23514');
  });
});

// ---------------------------------------------------------------------------------------------
describe('F7: name hygiene', () => {
  const bad = [
    ' leading',
    'trailing ',
    '   ',
    'zero\u200bwidth',
    'joiner\u200dx',
    'bom\ufeffx',
    'line\u2028sep',
    'para\u2029sep',
    'letter\u061cmark',
    '\u00a0nbsp',
  ];
  const good = ['Main Club', 'Ñandú Café', 'Pilipinas 2'];
  const targets: [string, (name: string) => Promise<string | undefined>][] = [
    [
      'branches.name',
      (n) =>
        appState(`INSERT INTO branches (id, code, name) VALUES ($1, $2, $3)`, [
          randomUUID(),
          `N${randomBytes(4).toString('hex').toUpperCase()}`,
          n,
        ]),
    ],
    [
      'operators.display_name',
      async (n) => asApp((c) => sqlStateOfFailure(operator(c, { display_name: n }))),
    ],
    [
      'operator_sessions.device_label',
      async (n) =>
        asApp(async (c) => {
          const id = await operator(c);
          return sqlStateOfFailure(
            c.query(
              `INSERT INTO operator_sessions (id, operator_id, app, device_label, refresh_token_hash, created_at, last_used_at, expires_at, absolute_expires_at) VALUES ($1, $2, 'manager_web', $3, $4, $5, $5, $6, '2027-01-20T10:00:00Z')`,
              [randomUUID(), id, n, token(), now, later],
            ),
          );
        }),
    ],
  ];
  for (const [name, insert] of targets) {
    it(`${name} refuses whitespace-only, padded and invisible-character names`, async () => {
      for (const value of bad) {
        expect(await insert(value), JSON.stringify(value)).toBe('23514');
      }
      for (const value of good) expect(await insert(value), value).toBeUndefined();
    });
  }
  it('permission_sets.name refuses the same names', async () => {
    for (const value of bad) {
      expect(
        await appState(`INSERT INTO permission_sets (id, name) VALUES ($1, $2)`, [
          randomUUID(),
          value,
        ]),
        JSON.stringify(value),
      ).toBe('23514');
    }
  });
  it('the organization name too', async () => {
    const state = (n: string) =>
      asMigrator(async (c) => {
        await c.query('BEGIN');
        try {
          return await sqlStateOfFailure(
            c.query(`INSERT INTO organization (id, name) VALUES ($1, $2)`, [randomUUID(), n]),
          );
        } finally {
          await c.query('ROLLBACK');
        }
      });
    for (const value of bad) expect(await state(value), JSON.stringify(value)).toBe('23514');
    expect(await state('Club')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
describe('F8: every guard fires in every replication mode', () => {
  it('has ENABLE ALWAYS on every non-internal trigger of the schema', async () => {
    const rows = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT c.relname, t.tgname, t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                 WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace AND t.tgenabled <> 'A'`,
      ),
    );
    expect(rows).toEqual([]);
  });

  it('refuses a change of an immutable column with session_replication_role = replica', async () => {
    const state = await asSuper(async (c) => {
      await c.query('SET session_replication_role = replica');
      return sqlStateOfFailure(
        c.query(`UPDATE permission_sets SET name = 'Boss' WHERE system_key = 'owner'`),
      );
    });
    expect(state).toBe('CG003');
  });
});

// ---------------------------------------------------------------------------------------------
describe('code review: the column-level revoke of club_append_only', () => {
  let box: Sandbox;
  beforeAll(async () => {
    box = await Sandbox.create();
    const admin = await box.superClient('postgres');
    try {
      await admin.query(`CREATE ROLE ${box.outsiderRole} NOLOGIN`);
    } finally {
      await admin.end();
    }
    const dir = await box.migrationsDir({});
    await cp(defaultMigrationsDir(), dir, { recursive: true });
    // The number after the last file of the folder: later tasks add migrations of their own.
    const cols = `${String((await readdir(dir)).length + 1).padStart(4, '0')}_cols.sql`;
    await box.writeFiles(dir, {
      [cols]: `
CREATE TABLE ledger_cols (id uuid PRIMARY KEY, note text);
CREATE TABLE control_cols (id uuid PRIMARY KEY, note text);
-- A role that holds only column-level rights (not in the table ACL), on the [F] table and on a control table.
GRANT SELECT (id), UPDATE (note), REFERENCES (note) ON ledger_cols TO ${box.outsiderRole};
GRANT SELECT (id), UPDATE (note), REFERENCES (note) ON control_cols TO ${box.outsiderRole};
SELECT club_append_only('public.ledger_cols');
SELECT club_app_privileges('public.ledger_cols', 'SELECT, INSERT');
SELECT club_app_privileges('public.control_cols', 'SELECT, INSERT');
`,
    });
    await box.migrate(dir);
  });
  afterAll(async () => {
    await box.destroy();
  });

  it('takes UPDATE and REFERENCES on single columns away from a role that has no table-level right', async () => {
    const rows = await box.as(box.superUrl(), (c) =>
      rowsOf(
        c,
        `SELECT t.name,
                has_any_column_privilege($1, t.name::regclass, 'UPDATE') AS upd,
                has_any_column_privilege($1, t.name::regclass, 'REFERENCES') AS refs,
                has_any_column_privilege($1, t.name::regclass, 'SELECT') AS sel
         FROM (VALUES ('ledger_cols'), ('control_cols')) AS t(name) ORDER BY 1`,
        [box.outsiderRole],
      ),
    );
    // The control table keeps the column rights, so the test would see them if the loop did not remove them.
    expect(rows).toEqual([
      { name: 'control_cols', upd: true, refs: true, sel: true },
      { name: 'ledger_cols', upd: false, refs: false, sel: true },
    ]);
  });
});
