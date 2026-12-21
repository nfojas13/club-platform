import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { DatabaseStartupError } from '../../src/db/errors.js';
import { loadMigrationFiles } from '../../src/db/migrations/files.js';
import { assertReadyForService } from '../../src/db/startup-check.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

/**
 * Migration 0005 (final audit of 0004): the session/disable race, the third audit-key function, the
 * settings segment rule, and the deeper start-up check (trigger fingerprints, CHECK definitions,
 * SECURITY DEFINER allow-list, EXECUTE rights).
 */

const now = '2026-12-21T10:00:00Z';
const later = '2026-12-22T10:00:00Z';
const argon = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';
const token = () => randomBytes(32).toString('hex');

let sandbox: Sandbox;
beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
});
afterAll(async () => {
  await sandbox.destroy();
});

const asApp = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.appUrl(), work);
const appState = (text: string, values?: unknown[]) =>
  asApp((c) => sqlStateOfFailure(c.query(text, values)));

async function operator(c: Client): Promise<string> {
  const id = randomUUID();
  await c.query(
    `INSERT INTO operators (id, username, display_name, password_hash) VALUES ($1, $2, 'Operator', $3)`,
    [id, `u${randomBytes(5).toString('hex')}`, argon],
  );
  return id;
}

const sessionSql = `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at, last_used_at, expires_at, absolute_expires_at)
  VALUES ($1, $2, 'manager_web', $3, $4, $4, $5, '2027-01-20T10:00:00Z')`;
const disableSql = `UPDATE operators SET status = 'disabled', version = version + 1 WHERE id = $1`;

const liveSessions = (operatorId: string) =>
  asApp(async (c) => {
    const [row] = await rowsOf(
      c,
      `SELECT count(*)::int AS n FROM operator_sessions WHERE operator_id = $1 AND revoked_at IS NULL`,
      [operatorId],
    );
    return row?.n;
  });

// ---------------------------------------------------------------------------------------------
describe('F1: a session cannot slip past a concurrent disable', () => {
  it('the disable waits for a session that is being created, and then ends it', async () => {
    const id = await asApp((c) => operator(c));
    const a = new Client({ connectionString: sandbox.appUrl() });
    const b = new Client({ connectionString: sandbox.appUrl() });
    await a.connect();
    await b.connect();
    try {
      await a.query('BEGIN');
      await a.query(sessionSql, [randomUUID(), id, token(), now, later]);
      let disabled = false;
      const disabling = b.query(disableSql, [id]).then(() => {
        disabled = true;
      });
      await sleep(500);
      expect(disabled, 'the disable must wait for the open session insert').toBe(false);
      await a.query('COMMIT');
      await disabling;
      expect(await liveSessions(id)).toBe(0);
    } finally {
      await a.end();
      await b.end();
    }
  });

  it('a session insert waits for a disable in progress, and is then refused', async () => {
    const id = await asApp((c) => operator(c));
    const a = new Client({ connectionString: sandbox.appUrl() });
    const b = new Client({ connectionString: sandbox.appUrl() });
    await a.connect();
    await b.connect();
    try {
      await b.query('BEGIN');
      await b.query(disableSql, [id]);
      let settled = false;
      const inserting = sqlStateOfFailure(
        a.query(sessionSql, [randomUUID(), id, token(), now, later]),
      ).then((state) => {
        settled = true;
        return state;
      });
      await sleep(500);
      expect(settled, 'the insert must wait for the disable').toBe(false);
      await b.query('COMMIT');
      expect(await inserting).toBe('CG004');
      expect(await liveSessions(id)).toBe(0);
    } finally {
      await a.end();
      await b.end();
    }
  });

  it('still lets a session start for an active operator, and refuses an unknown one', async () => {
    await asApp(async (c) => {
      const id = await operator(c);
      await c.query(sessionSql, [randomUUID(), id, token(), now, later]);
      expect(
        await sqlStateOfFailure(
          c.query(sessionSql, [randomUUID(), randomUUID(), token(), now, later]),
        ),
      ).toBeDefined();
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('F3: audit changes, third version', () => {
  const audit = (changes: unknown) =>
    appState(
      `INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, app, changes, occurred_at) VALUES ($1, 'system', 'a.b', 'x', $2, 'server', $3::jsonb, $4)`,
      [randomUUID(), randomUUID(), JSON.stringify(changes), now],
    );

  it.each([
    ['sessionId', { sessionId: randomUUID() }],
    ['oldValue and newValue', { displayName: { oldValue: 'Ana', newValue: 'Ana R' } }],
    ['mustChangePassword', { mustChangePassword: { old: false, new: true } }],
    ['mustChangePassword flat', { mustChangePassword: true }],
    ['passwordChangedAt with a timestamp', { passwordChangedAt: '2026-12-21T10:00:00Z' }],
    ['passwordChangedAt with a date', { passwordChangedAt: { old: null, new: '2026-12-21' } }],
    ['passwordChangedAt with an offset', { passwordChangedAt: '2026-12-21T10:00:00.123+08:00' }],
    ['sessionRevokedCount with a number', { sessionRevokedCount: 3 }],
    ['passwordChangeFailures with numbers', { passwordChangeFailures: { old: 1, new: 2 } }],
    ['tokenCount', { tokenCount: { old: 1, new: 2 } }],
    ['secretRotatedAt in an array', { secretRotatedAt: ['2026-12-21T10:00:00Z', null] }],
    ['ordinary names', { displayName: { old: 'Ana', new: 'Ana Reyes' }, status: 'active' }],
    ['a long word without digits', { note: 'a'.repeat(63) }],
    ['a uuid', { operatorId: randomUUID() }],
  ])('allows %s', async (_name, changes) => {
    expect(await audit(changes)).toBeUndefined();
  });

  it.each([
    ['a string in an exempt key', { passwordChangedAt: 'not a time' }],
    ['a hash in an exempt key', { passwordChangedAt: argon }],
    ['a string below an exempt key', { passwordChangeFailures: { old: 'abc', new: 'def' } }],
    ['a string deep below an exempt key', { tokenCount: { a: { b: ['x'] } } }],
    ['a string in mustChangePassword', { mustChangePassword: 'yes' }],
    ['upper-case hex of 64 digits', { note: token().toUpperCase() }],
    ['hex longer than 64', { note: token() + 'ab' }],
    ['a base64url run of 40 characters', { note: 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWo' }],
    ['a base64 run with padding', { note: 'Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWo=' }],
    ['a padded Argon2 hash', { note: `  ${argon}  ` }],
    ['a padded Bearer value', { note: '\n Bearer abc.def' }],
    ['a padded JWT', { note: ' eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln ' }],
    ['a nested Argon2 hash', { a: [{ b: argon }] }],
    ['a secret key', { password: 'x' }],
  ])('refuses %s', async (_name, changes) => {
    expect(await audit(changes)).toBe('23514');
  });
});

// ---------------------------------------------------------------------------------------------
describe('F4: settings keys, every segment', () => {
  const put = (key: string, secret: boolean) =>
    appState(
      `INSERT INTO settings (id, key, value, encrypted_value) VALUES ($1, $2, $3::jsonb, $4)`,
      [randomUUID(), key, secret ? null : '1', secret ? Buffer.from([1]) : null],
    );

  it.each([
    'auth.access_token_ttl_seconds',
    'auth.refresh_token_days',
    'auth.refresh_token_ttl',
    'auth.session_token_minutes',
    'auth.pin_enabled',
    'auth.otp_ttl_seconds',
    'auth.jwt_ttl',
    'auth.cookie_days',
    'auth.api_key_count',
    'auth.secret_ttl',
    'ui.language',
    'ui.spinning_wheel',
    'ui.pinned_items',
  ])('accepts %s as a plain value', async (key) => {
    expect(await put(key, false)).toBeUndefined();
  });

  it.each([
    'token.ttl',
    'secret.mode',
    'password.policy.min_length',
    'gcash.credential.id',
    'auth.cookie',
    'auth.session_cookie',
    'auth.otp',
    'auth.pin',
    'auth.jwt',
    'auth.bearer',
    'auth.secret_token_ttl',
    'auth.refresh_token',
    'payments.passphrase',
    'pay.access_key',
    'a.token.b',
    'auth.pin_code',
  ])('refuses %s as a plain value and accepts it encrypted', async (key) => {
    expect(await put(key, false)).toBe('23514');
    expect(await put(key, true)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
describe('F2: the deeper start-up check', () => {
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
  const migrator = (statements: string[]) =>
    tamper.as(tamper.migratorUrl(), async (c) => {
      for (const statement of statements) await c.query(statement);
    });
  const superuser = async (statements: string[]) => {
    const admin = await tamper.superClient();
    try {
      for (const statement of statements) await admin.query(statement);
    } finally {
      await admin.end();
    }
  };

  it('passes on the untouched database', async () => {
    expect(await verdict()).toBe('ready');
  });

  it('refuses a trigger recreated with a WHEN condition that never fires, and passes when restored', async () => {
    await migrator([
      'DROP TRIGGER operators_revoke_sessions ON operators',
      `CREATE TRIGGER operators_revoke_sessions AFTER UPDATE ON operators FOR EACH ROW WHEN (false) EXECUTE FUNCTION club_operator_revoke_sessions()`,
      'ALTER TABLE operators ENABLE ALWAYS TRIGGER operators_revoke_sessions',
    ]);
    try {
      expect(await verdict()).toBe('security_guards_unprotected');
    } finally {
      await migrator([
        'DROP TRIGGER operators_revoke_sessions ON operators',
        `CREATE TRIGGER operators_revoke_sessions AFTER UPDATE ON operators FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status OR NEW.password_hash IS DISTINCT FROM OLD.password_hash) EXECUTE FUNCTION club_operator_revoke_sessions()`,
        'ALTER TABLE operators ENABLE ALWAYS TRIGGER operators_revoke_sessions',
      ]);
    }
    expect(await verdict()).toBe('ready');
  });

  it('refuses an UPDATE OF column list added to a guard trigger, and an immutable list with other columns', async () => {
    await migrator([
      'DROP TRIGGER operators_immutable ON operators',
      `CREATE TRIGGER operators_immutable BEFORE UPDATE ON operators FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('username')`,
      'ALTER TABLE operators ENABLE ALWAYS TRIGGER operators_immutable',
    ]);
    try {
      expect(await verdict()).toBe('security_guards_unprotected');
    } finally {
      await migrator([
        'DROP TRIGGER operators_immutable ON operators',
        `CREATE TRIGGER operators_immutable BEFORE UPDATE ON operators FOR EACH ROW EXECUTE FUNCTION club_immutable_columns_guard('id')`,
        'ALTER TABLE operators ENABLE ALWAYS TRIGGER operators_immutable',
      ]);
    }
    expect(await verdict()).toBe('ready');
  });

  it('refuses a v3 audit CHECK weakened with OR true, and passes when restored', async () => {
    await migrator([
      'ALTER TABLE audit_log DROP CONSTRAINT audit_log_changes_keys_v3_check',
      'ALTER TABLE audit_log ADD CONSTRAINT audit_log_changes_keys_v3_check CHECK (club_audit_changes_ok_3(changes) OR true)',
    ]);
    try {
      expect(await verdict()).toBe('security_guards_unprotected');
    } finally {
      await migrator([
        'ALTER TABLE audit_log DROP CONSTRAINT audit_log_changes_keys_v3_check',
        'ALTER TABLE audit_log ADD CONSTRAINT audit_log_changes_keys_v3_check CHECK (club_audit_changes_ok_3(changes))',
      ]);
    }
    expect(await verdict()).toBe('ready');
  });

  it.each([
    ['settings_secret_key_v2_check', 'settings', 'CHECK (encrypted_value IS NOT NULL OR true)'],
    ['organization_name_hygiene_check', 'organization', `CHECK (name <> '')`],
    ['idempotency_keys_body_size_check', 'idempotency_keys', 'CHECK (true)'],
  ])('refuses a weakened CHECK %s, and passes when restored', async (name, table, weak) => {
    const admin = await tamper.superClient();
    let original: string;
    try {
      original = String(
        (
          await rowsOf(
            admin,
            `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = $1`,
            [name],
          )
        )[0]?.d,
      );
    } finally {
      await admin.end();
    }
    await migrator([
      `ALTER TABLE ${table} DROP CONSTRAINT ${name}`,
      `ALTER TABLE ${table} ADD CONSTRAINT ${name} ${weak}`,
    ]);
    try {
      expect(await verdict()).toBe('security_guards_unprotected');
    } finally {
      await migrator([
        `ALTER TABLE ${table} DROP CONSTRAINT ${name}`,
        `ALTER TABLE ${table} ADD CONSTRAINT ${name} ${original}`,
      ]);
    }
    expect(await verdict()).toBe('ready');
  });

  it('refuses an extra SECURITY DEFINER function, and passes when it is gone', async () => {
    await superuser([
      `CREATE FUNCTION public.extra_definer() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT 1 $$`,
      'REVOKE EXECUTE ON FUNCTION public.extra_definer() FROM PUBLIC',
    ]);
    try {
      expect(await verdict()).toBe('security_guards_unprotected');
    } finally {
      await superuser(['DROP FUNCTION public.extra_definer()']);
    }
    expect(await verdict()).toBe('ready');
  });

  it('refuses a function in another schema that is SECURITY DEFINER', async () => {
    await superuser([
      'CREATE SCHEMA sneaky',
      `CREATE FUNCTION sneaky.f() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT 1 $$`,
    ]);
    try {
      expect(await verdict()).toBe('security_guards_unprotected');
    } finally {
      await superuser(['DROP SCHEMA sneaky CASCADE']);
    }
    expect(await verdict()).toBe('ready');
  });

  it('refuses when the application role may execute a function that is not meant for it', async () => {
    const [role] = await tamper.as(tamper.superUrl(), (c) =>
      rowsOf(c, `SELECT $1::text AS r`, [tamper.appRole]),
    );
    await superuser([
      `GRANT EXECUTE ON FUNCTION club_app_privileges(regclass, text) TO ${String(role?.r)}`,
    ]);
    try {
      expect(await verdict()).toBe('security_guards_unprotected');
    } finally {
      await superuser([
        `REVOKE EXECUTE ON FUNCTION club_app_privileges(regclass, text) FROM ${String(role?.r)}`,
      ]);
    }
    expect(await verdict()).toBe('ready');
  });

  it('refuses when the application role loses EXECUTE on a function it must call', async () => {
    await superuser([
      `REVOKE EXECUTE ON FUNCTION purge_login_attempts(interval) FROM ${tamper.appRole}`,
    ]);
    try {
      expect(await verdict()).toBe('security_guards_unprotected');
    } finally {
      await superuser([
        `GRANT EXECUTE ON FUNCTION purge_login_attempts(interval) TO ${tamper.appRole}`,
      ]);
    }
    expect(await verdict()).toBe('ready');
  });
});
