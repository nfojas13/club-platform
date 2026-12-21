import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { DatabaseStartupError } from '../../src/db/errors.js';
import { SECURITY_CHECKS, SECURITY_FUNCTIONS, SECURITY_TRIGGERS } from '../../src/db/guards.js';
import { loadMigrationFiles } from '../../src/db/migrations/files.js';
import { checkSchema } from '../../src/db/schema/compare.js';
import { assertReadyForService } from '../../src/db/startup-check.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

/**
 * Migration 0004 (second hardening round): recursive audit key check with value check, settings
 * secret-key rule, disabled-operator and retired-token triggers, more invisible characters, the
 * octet-length cap, and the start-up check of the security triggers and functions.
 */

const now = '2026-12-21T10:00:00Z';
const later = '2026-12-22T10:00:00Z';
const argon = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';
const token = () => randomBytes(32).toString('hex');

let sandbox: Sandbox;
let asApp: <T>(work: (c: Client) => Promise<T>) => Promise<T>;
let asSuper: <T>(work: (c: Client) => Promise<T>) => Promise<T>;

beforeAll(async () => {
  sandbox = await Sandbox.create();
  asApp = (work) => sandbox.as(sandbox.appUrl(), work);
  asSuper = (work) => sandbox.as(sandbox.superUrl(), work);
  await sandbox.migrate(defaultMigrationsDir());
});
afterAll(async () => {
  await sandbox.destroy();
});

const appState = (text: string, values?: unknown[]) =>
  asApp((c) => sqlStateOfFailure(c.query(text, values)));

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

const insertSession = (c: Client, operatorId: string, hash: string) =>
  c.query(
    `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at, last_used_at, expires_at, absolute_expires_at)
     VALUES ($1, $2, 'manager_web', $3, $4, $4, $5, '2027-01-20T10:00:00Z')`,
    [randomUUID(), operatorId, hash, now, later],
  );

// ---------------------------------------------------------------------------------------------
describe('M1: audit changes keys and values', () => {
  const audit = (changes: unknown) =>
    appState(
      `INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, app, changes, occurred_at) VALUES ($1, 'system', 'a.b', 'x', $2, 'server', $3::jsonb, $4)`,
      [randomUUID(), randomUUID(), JSON.stringify(changes), now],
    );

  it.each([
    'credential',
    'credentials',
    'authorization',
    'Authorization',
    'cookie',
    'setCookie',
    'bearer',
    'bearerToken',
    'jwt',
    'accessJwt',
    'otp',
    'totp_otp',
    'cvv',
    'cardCvv',
    'pin',
    'newPin',
    'oldPin',
    'pin_hash',
    'pinHash',
    'PIN',
    'password',
    'newPassword',
    'refresh_token',
    'apiKey',
    'secret',
  ])('refuses the key %s', async (key) => {
    expect(await audit({ [key]: { old: 'a', new: 'b' } })).toBe('23514');
  });

  it('looks at nested keys, in objects and arrays, at any depth', async () => {
    expect(await audit({ displayName: { password: 'x' } })).toBe('23514');
    expect(await audit({ a: { b: { c: { d: { newPin: 1 } } } } })).toBe('23514');
    expect(await audit({ list: [{ ok: 1 }, { nested: [{ cookie: 'x' }] }] })).toBe('23514');
  });

  it.each([
    'passwordChangeFailures',
    'password_change_failures',
    'mustChangePassword',
    'must_change_password',
    'passwordChangedAt',
    'pinned',
    'spinning',
    'displayName',
    'status',
    'cookieCount',
    'tokenCount',
    'secretRotatedAt',
  ])('allows the key %s', async (key) => {
    expect(await audit({ [key]: { old: 1, new: 2 } })).toBeUndefined();
  });

  it('allows empty changes and nested names that are not secrets', async () => {
    expect(await audit({})).toBeUndefined();
    expect(await audit({ displayName: { old: 'A', new: 'B' }, tags: ['a', 'b'] })).toBeUndefined();
  });

  it.each([
    ['an Argon2 hash', { note: argon }],
    ['an Argon2 hash in an array', { list: [argon] }],
    ['a nested Argon2 hash', { a: { b: { old: argon } } }],
    ['a 64-hex token hash', { note: token() }],
    ['a Bearer value', { note: 'Bearer abc.def.ghi' }],
    ['a lower-case bearer value', { note: 'bearer abcdef' }],
    ['a JWT', { note: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl' }],
  ])('refuses a string value that looks like %s', async (_name, changes) => {
    expect(await audit(changes)).toBe('23514');
  });

  it('allows ordinary string values', async () => {
    expect(await audit({ displayName: { old: 'Ana', new: 'Ana Reyes' } })).toBeUndefined();
    expect(await audit({ note: 'a'.repeat(63) })).toBeUndefined();
  });

  it('does not put the refused value in the error message', async () => {
    const value = token();
    const message = await asApp(async (c) => {
      try {
        await c.query(
          `INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, app, changes, occurred_at) VALUES ($1, 'system', 'a.b', 'x', $2, 'server', $3::jsonb, $4)`,
          [randomUUID(), randomUUID(), JSON.stringify({ note: value }), now],
        );
        return '';
      } catch (err) {
        return (err as Error).message;
      }
    });
    expect(message).not.toBe('');
    expect(message).not.toContain(value);
  });
});

// ---------------------------------------------------------------------------------------------
describe('M2: settings keys that name a secret', () => {
  const put = (key: string, value: string | null, secret: Buffer | null) =>
    appState(
      `INSERT INTO settings (id, key, value, encrypted_value) VALUES ($1, $2, $3::jsonb, $4)`,
      [randomUUID(), key, value, secret],
    );

  it.each([
    'auth.access_token_ttl_seconds',
    'auth.refresh_token_days',
    'auth.refresh_token_ttl',
    'auth.session_token_minutes',
    'auth.token_enabled',
    'auth.api_key_count',
    'ui.language',
    'auth.secret_ttl',
  ])('accepts %s as a plain value', async (key) => {
    expect(await put(key, '1', null)).toBeUndefined();
  });

  it.each([
    'payments.passphrase',
    'pay.access_key',
    'auth.refresh_token',
    'mail.password',
    'payments.api_key',
    'auth.signing_key',
    'webhook.secret',
    'gcash.private_key',
    'gcash.credential',
    'gcash.hmac',
  ])('refuses %s as a plain value and accepts it encrypted', async (key) => {
    expect(await put(key, '"x"', null)).toBe('23514');
    expect(await put(`${key}`, null, Buffer.from([1]))).toBeUndefined();
  });

  it('looks at the last segment of the key', async () => {
    // since 0005 every segment is tested (see hardening3.int.test.ts)
    expect(await put('auth.token', '1', null)).toBe('23514');
    expect(await put('token.ttl', '1', null)).toBe('23514');
  });
});

// ---------------------------------------------------------------------------------------------
describe('L1 and L2: session triggers', () => {
  it('refuses a new session for a disabled operator, and allows one for an active one', async () => {
    await asApp(async (c) => {
      const active = await operator(c);
      await insertSession(c, active, token());
      const disabled = await operator(c);
      await c.query(`UPDATE operators SET status = 'disabled', version = 2 WHERE id = $1`, [
        disabled,
      ]);
      expect(await sqlStateOfFailure(insertSession(c, disabled, token()))).toBe('CG004');
    });
  });

  it('refuses a refresh token hash that was retired, without showing it', async () => {
    await asApp(async (c) => {
      const id = await operator(c);
      const first = token();
      const second = token();
      const sessionId = randomUUID();
      await c.query(
        `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at, last_used_at, expires_at, absolute_expires_at)
         VALUES ($1, $2, 'manager_web', $3, $4, $4, $5, '2027-01-20T10:00:00Z')`,
        [sessionId, id, first, now, later],
      );
      await c.query(
        `UPDATE operator_sessions SET refresh_token_hash = $2, last_used_at = $3, expires_at = $4 WHERE id = $1`,
        [sessionId, second, later, '2026-12-29T10:00:00Z'],
      );
      let message = '';
      let state: string | undefined;
      try {
        await c.query(
          `UPDATE operator_sessions SET refresh_token_hash = $2, last_used_at = $3, expires_at = $4 WHERE id = $1`,
          [sessionId, first, later, '2026-12-29T10:00:00Z'],
        );
      } catch (err) {
        state = (err as { code?: string }).code;
        message = (err as Error).message;
      }
      expect(state).toBe('CG004');
      expect(message).not.toContain(first);
      // A new session cannot start with a retired hash either.
      expect(await sqlStateOfFailure(insertSession(c, id, first))).toBe('CG004');
      // A fresh hash is fine.
      await insertSession(c, id, token());
    });
  });
});

// ---------------------------------------------------------------------------------------------
describe('L3: name hygiene, second list', () => {
  const bad = [
    'soft\u00adhyphen',
    'word\u2060joiner',
    'invisible\u2062times',
    'func\u2061x',
    'hangul\u3164filler',
    'hangul\u115fchoseong',
    'hangul\u1160jungseong',
    'variation\ufe0fselector',
    'variation\ufe00one',
    'tag\u{e0041}char',
    'tag\u{e0001}x',
    'double  space',
    'tab\t\ttab',
    'mixed \u00a0space',
  ];
  const good = [
    'Main Club',
    'José Ñandú',
    "O'Brien",
    'D\u2019Angelo',
    'Anne-Marie',
    'Mary Ann',
    'Réné',
    'Ana Maria dela Cruz',
    '\u0e2a\u0e27\u0e31\u0e2a\u0e14\u0e35',
  ];

  it('refuses the new invisible characters and double spaces, in every name column', async () => {
    const targets: [string, (n: string) => Promise<string | undefined>][] = [
      [
        'organization',
        (n) =>
          appState(
            `INSERT INTO organization (id, name, currency, time_zone) VALUES ($1, $2, 'PHP', 'Asia/Manila')`,
            [randomUUID(), n],
          ),
      ],
      [
        'branches',
        (n) =>
          appState(`INSERT INTO branches (id, code, name) VALUES ($1, $2, $3)`, [
            randomUUID(),
            `N${randomBytes(4).toString('hex').toUpperCase()}`,
            n,
          ]),
      ],
      [
        'permission_sets',
        (n) =>
          appState(`INSERT INTO permission_sets (id, name) VALUES ($1, $2)`, [randomUUID(), n]),
      ],
      ['operators', (n) => asApp((c) => sqlStateOfFailure(operator(c, { display_name: n })))],
      [
        'operator_sessions',
        (n) =>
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
      for (const value of bad) {
        // organization is a single row: it fails on the CHECK or on the single-row rule, never succeeds
        const state = await insert(value);
        expect(state, `${name}: ${JSON.stringify(value)}`).toBeDefined();
        if (name !== 'organization') {
          expect(state, `${name}: ${JSON.stringify(value)}`).toBe('23514');
        }
      }
      if (name !== 'organization') {
        for (const value of good) {
          expect(await insert(value), `${name}: ${value}`).toBeUndefined();
        }
      }
    }
  });

  it('still refuses zero-width joiners (they were refused before)', async () => {
    expect(
      await appState(`INSERT INTO permission_sets (id, name) VALUES ($1, $2)`, [
        randomUUID(),
        'a\u200cb',
      ]),
    ).toBe('23514');
  });
});

// ---------------------------------------------------------------------------------------------
describe('response body cap uses octet_length', () => {
  const put = (body: string) =>
    appState(
      `INSERT INTO idempotency_keys (scope, key, request_hash, response_status, response_body) VALUES ($1, $2, $3, 200, $4::jsonb)`,
      [`operator:size:${randomUUID()}`, 'k', token(), JSON.stringify({ data: body })],
    );

  it('counts the text the JSON prints, not the stored size', async () => {
    // Compressible text is small when stored but large when printed: pg_column_size would let it in.
    expect(await put('x'.repeat(1000))).toBeUndefined();
    expect(await put('x'.repeat(300_000))).toBe('23514');
    expect(await put('x'.repeat(262_100))).toBeUndefined();
    // multi-byte characters count as bytes
    expect(await put('\u00e9'.repeat(140_000))).toBe('23514');
  });
});

// ---------------------------------------------------------------------------------------------
describe('M3b: the start-up check of the security triggers and functions', () => {
  it('has constants that equal what the migrations created', async () => {
    const functions = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT p.proname, p.prosrc, p.prosecdef, p.proconfig::text AS config, l.lanname
         FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
         WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY($1) ORDER BY 1`,
        [SECURITY_FUNCTIONS.map((f) => f.name)],
      ),
    );
    expect(functions).toHaveLength(SECURITY_FUNCTIONS.length);
    for (const row of functions) {
      const expected = SECURITY_FUNCTIONS.find((f) => f.name === row.proname);
      expect(
        {
          sha: createHash('sha256').update(String(row.prosrc), 'utf8').digest('hex'),
          definer: row.prosecdef,
          lang: row.lanname,
          config: row.config,
        },
        String(row.proname),
      ).toEqual({
        sha: expected?.sha256,
        definer: expected?.definer,
        lang: expected?.language,
        config: '{search_path=pg_catalog}',
      });
    }
    // every club_* function that is not a helper is listed
    const all = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosecdef ORDER BY 1`,
      ),
    );
    expect(all.map((r) => r.proname)).toEqual(
      SECURITY_FUNCTIONS.filter((f) => f.definer)
        .map((f) => f.name)
        .sort(),
    );
    const triggers = await asSuper((c) =>
      rowsOf(
        c,
        `SELECT c.relname AS "table", t.tgname AS name, p.proname AS "function"
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
         WHERE NOT t.tgisinternal AND c.relname = ANY($1) AND p.proname LIKE 'club\\_%' AND p.proname <> 'club_append_only_guard'
         ORDER BY 1, 2`,
        [[...new Set(SECURITY_TRIGGERS.map((t) => t.table))]],
      ),
    );
    expect(triggers).toEqual(
      [...SECURITY_TRIGGERS]
        .map((t) => ({ table: t.table, name: t.name, function: t.function }))
        .sort((a, b) => (a.table + a.name).localeCompare(b.table + b.name, 'en')),
    );
    expect(SECURITY_CHECKS.map((k) => k.name)).toContain('audit_log_changes_keys_v3_check');
  });

  describe('tampering', () => {
    let tamper: Sandbox;
    const saved = new Map<string, string>();
    beforeAll(async () => {
      tamper = await Sandbox.create();
      await tamper.migrate(defaultMigrationsDir());
      const admin = await tamper.superClient();
      try {
        for (const f of SECURITY_FUNCTIONS) {
          const [row] = await rowsOf(admin, `SELECT pg_get_functiondef(to_regproc($1)) AS d`, [
            `public.${f.name}`,
          ]);
          saved.set(f.name, String(row?.d));
        }
        for (const t of SECURITY_TRIGGERS) {
          const [row] = await rowsOf(
            admin,
            `SELECT pg_get_triggerdef(oid) AS d FROM pg_trigger WHERE tgname = $1 AND tgrelid = to_regclass($2)`,
            [t.name, `public.${t.table}`],
          );
          saved.set(`trigger:${t.name}`, String(row?.d));
        }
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
    const migrator = (statements: string[]) =>
      tamper.as(tamper.migratorUrl(), async (c) => {
        for (const statement of statements) await c.query(statement);
      });

    it('passes on the untouched database', async () => {
      expect(await verdict()).toBe('ready');
    });

    it.each(SECURITY_TRIGGERS.map((t) => [t.name, t] as const))(
      'refuses to start when trigger %s is dropped, and again passes when restored',
      async (name, t) => {
        await migrator([`DROP TRIGGER ${name} ON ${t.table}`]);
        try {
          expect(await verdict()).toBe('security_guards_unprotected');
        } finally {
          await migrator([
            String(saved.get(`trigger:${name}`)),
            `ALTER TABLE ${t.table} ENABLE ALWAYS TRIGGER ${name}`,
          ]);
        }
        expect(await verdict()).toBe('ready');
      },
    );

    it.each(SECURITY_TRIGGERS.map((t) => [t.name, t] as const))(
      'refuses to start when trigger %s is switched to the ordinary mode',
      async (name, t) => {
        await migrator([`ALTER TABLE ${t.table} ENABLE TRIGGER ${name}`]);
        try {
          expect(await verdict()).toBe('security_guards_unprotected');
        } finally {
          await migrator([`ALTER TABLE ${t.table} ENABLE ALWAYS TRIGGER ${name}`]);
        }
        expect(await verdict()).toBe('ready');
      },
    );

    it.each(SECURITY_FUNCTIONS.map((f) => [f.name] as const))(
      'refuses to start when the body of %s is changed, and again passes when restored',
      async (name) => {
        const def = String(saved.get(name));
        // The same text with one more space inside the body: the hash must differ.
        const changed = def.replace(/\$function\$([\s\S]*)\$function\$/, (_m, body: string) => {
          return `$function$${body} $function$`;
        });
        expect(changed).not.toBe(def);
        await migrator([changed]);
        try {
          expect(await verdict()).toBe('security_guards_unprotected');
        } finally {
          await migrator([def]);
        }
        expect(await verdict()).toBe('ready');
      },
    );

    it('refuses to start when a guard function is made SECURITY DEFINER or loses its search_path', async () => {
      await migrator([`ALTER FUNCTION club_session_guard() SECURITY DEFINER`]);
      try {
        expect(await verdict()).toBe('security_guards_unprotected');
      } finally {
        await migrator([`ALTER FUNCTION club_session_guard() SECURITY INVOKER`]);
      }
      await migrator([`ALTER FUNCTION club_operator_guard() RESET search_path`]);
      try {
        expect(await verdict()).toBe('security_guards_unprotected');
      } finally {
        await migrator([`ALTER FUNCTION club_operator_guard() SET search_path = pg_catalog`]);
      }
      expect(await verdict()).toBe('ready');
    });

    it('refuses to start when the audit_log key CHECK is dropped or not validated', async () => {
      await migrator([`ALTER TABLE audit_log DROP CONSTRAINT audit_log_changes_keys_v3_check`]);
      try {
        expect(await verdict()).toBe('security_guards_unprotected');
      } finally {
        await migrator([
          `ALTER TABLE audit_log ADD CONSTRAINT audit_log_changes_keys_v3_check CHECK (club_audit_changes_ok_3(changes))`,
        ]);
      }
      expect(await verdict()).toBe('ready');
      await migrator([
        `ALTER TABLE audit_log DROP CONSTRAINT audit_log_changes_keys_v3_check`,
        `ALTER TABLE audit_log ADD CONSTRAINT audit_log_changes_keys_v3_check CHECK (club_audit_changes_ok_3(changes)) NOT VALID`,
      ]);
      try {
        expect(await verdict()).toBe('security_guards_unprotected');
      } finally {
        await migrator([
          `ALTER TABLE audit_log DROP CONSTRAINT audit_log_changes_keys_v3_check`,
          `ALTER TABLE audit_log ADD CONSTRAINT audit_log_changes_keys_v3_check CHECK (club_audit_changes_ok_3(changes))`,
        ]);
      }
      expect(await verdict()).toBe('ready');
    });

    it('refuses with a fixed text that carries no name from the database', async () => {
      await migrator([`DROP TRIGGER operator_sessions_guard ON operator_sessions`]);
      try {
        const files = await loadMigrationFiles(defaultMigrationsDir());
        const text = await tamper.as(tamper.appUrl(), async (c) => {
          try {
            await assertReadyForService(c, files);
            return '';
          } catch (err) {
            return (err as Error).message;
          }
        });
        expect(text).not.toBe('');
        expect(text).not.toContain('operator_sessions_guard');
      } finally {
        await migrator([
          String(saved.get('trigger:operator_sessions_guard')),
          `ALTER TABLE operator_sessions ENABLE ALWAYS TRIGGER operator_sessions_guard`,
        ]);
      }
    });
  });
});

describe('the Drizzle schema matches the database after 0004', () => {
  it('has no differences', async () => {
    const result = await asSuper((c) => checkSchema(c));
    expect(result).toEqual([]);
  });
});
