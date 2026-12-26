import { randomBytes, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/common/config/config.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { Database } from '../../src/db/database.js';
import { loadMigrationFiles } from '../../src/db/migrations/files.js';
import { sessionRepository } from '../../src/db/session-repository.js';
import { assertReadyForService } from '../../src/db/startup-check.js';
import { captureLogger, validEnv } from '../helpers.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

/**
 * P1-36, purge_session_history (migration 0010) against real PostgreSQL. Sessions are made and
 * purged as the application role; the superuser only cleans up, looks, and plants what the
 * application role cannot (many retired tokens, an extra right).
 */

let sandbox: Sandbox;
let operatorId: string;
const argon = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';
const token = () => randomBytes(32).toString('hex');

const asApp = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.appUrl(), work);
const asSuper = <T>(work: (c: Client) => Promise<T>) => sandbox.as(sandbox.superUrl(), work);

beforeAll(async () => {
  sandbox = await Sandbox.create();
  await sandbox.migrate(defaultMigrationsDir());
  operatorId = randomUUID();
  await asApp((c) =>
    c.query(
      `INSERT INTO operators (id, username, display_name, password_hash) VALUES ($1, 'purge', 'Purge', $2)`,
      [operatorId, argon],
    ),
  );
});
beforeEach(async () => {
  await asSuper((c) => c.query('DELETE FROM operator_sessions'));
});
afterAll(async () => {
  await sandbox.destroy();
});

/** A session made 200 days ago; it expires and was revoked the given number of days ago (negative: ahead). */
async function session(options: {
  expiredDaysAgo: number;
  revokedDaysAgo?: number;
  rotations?: number;
}): Promise<string> {
  const id = randomUUID();
  await asApp(async (c) => {
    await c.query(
      `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at, last_used_at,
         expires_at, absolute_expires_at)
       VALUES ($1, $2, 'manager_web', $3, now() - interval '200 days', now() - interval '200 days',
         now() - make_interval(days => $4), now() + interval '30 days')`,
      [id, operatorId, token(), options.expiredDaysAgo],
    );
    // Each rotation makes the database file one retired token.
    for (let i = 0; i < (options.rotations ?? 1); i++) {
      await c.query(`UPDATE operator_sessions SET refresh_token_hash = $2 WHERE id = $1`, [
        id,
        token(),
      ]);
    }
    if (options.revokedDaysAgo !== undefined) {
      await c.query(
        `UPDATE operator_sessions SET revoked_at = now() - make_interval(days => $2), revoked_reason = 'signed_out'
         WHERE id = $1`,
        [id, options.revokedDaysAgo],
      );
    }
  });
  return id;
}

const manyTokens = (sessionId: string, count: number) =>
  asSuper((c) =>
    c.query(
      `INSERT INTO operator_session_retired_tokens (token_hash, session_id, retired_at)
       SELECT encode(sha256(convert_to($1::text || g::text, 'UTF8')), 'hex'), $1::uuid, now() - interval '200 days'
       FROM generate_series(1, $2::int) g`,
      [sessionId, count],
    ),
  );

const purge = (retention: string | null = '90 days', batch: number | null = 5000) =>
  asApp(async (c) =>
    Number(
      (
        await rowsOf(c, `SELECT purge_session_history($1::interval, $2) AS n`, [retention, batch])
      )[0]?.n,
    ),
  );

const sessions = () =>
  asSuper(async (c) =>
    (await rowsOf(c, `SELECT id FROM operator_sessions`)).map((r) => String(r.id)).sort(),
  );
const tokensOf = (id: string) =>
  asSuper(async (c) =>
    Number(
      (
        await rowsOf(
          c,
          `SELECT count(*)::int AS n FROM operator_session_retired_tokens WHERE session_id = $1`,
          [id],
        )
      )[0]?.n,
    ),
  );

describe('purge_session_history', () => {
  it('removes sessions that ended more than 90 days ago, with their retired tokens, and nothing else', async () => {
    const revokedOld = await session({ expiredDaysAgo: -5, revokedDaysAgo: 91, rotations: 2 });
    const expiredOld = await session({ expiredDaysAgo: 91 });
    // Disabling an operator also revokes long-expired rows: the session ended when it expired.
    const revokedLate = await session({ expiredDaysAgo: 150, revokedDaysAgo: 0 });
    const revokedNew = await session({ expiredDaysAgo: -5, revokedDaysAgo: 89 });
    const expiredNew = await session({ expiredDaysAgo: 89 });
    const live = await session({ expiredDaysAgo: -5, rotations: 3 });
    await asSuper((c) =>
      c.query(
        `UPDATE operator_session_retired_tokens SET retired_at = now() - interval '190 days' WHERE session_id = $1`,
        [live],
      ),
    );

    // 4 tokens and 3 sessions.
    expect(await purge()).toBe(7);
    expect(await sessions()).toEqual([revokedNew, expiredNew, live].sort());
    for (const gone of [revokedOld, expiredOld, revokedLate]) expect(await tokensOf(gone)).toBe(0);
    expect(await tokensOf(revokedNew)).toBe(1);
    expect(await tokensOf(expiredNew)).toBe(1);
    expect(await tokensOf(live)).toBe(3);
    expect(await purge()).toBe(0);
  });

  it('keeps a recently used session although its revoked_at was backdated by the application role', async () => {
    const id = await session({ expiredDaysAgo: -5, rotations: 2 });
    await asApp(async (c) => {
      await c.query(
        `UPDATE operator_sessions SET last_used_at = now(), expires_at = now() + interval '7 days' WHERE id = $1`,
        [id],
      );
      await c.query(
        `UPDATE operator_sessions SET revoked_at = now() - interval '200 days', revoked_reason = 'signed_out'
         WHERE id = $1`,
        [id],
      );
    });
    expect(await purge()).toBe(0);
    expect(await sessions()).toEqual([id]);
    expect(await tokensOf(id)).toBe(2);
  });

  it.each(['0 days', '-400 days', '1 hour', null])(
    'never goes under 90 days (retention %s)',
    async (retention) => {
      const recent = await session({ expiredDaysAgo: 88 });
      const live = await session({ expiredDaysAgo: -5 });
      expect(await purge(retention)).toBe(0);
      expect(await sessions()).toEqual([recent, live].sort());
    },
  );

  it('keeps longer when asked to', async () => {
    const id = await session({ expiredDaysAgo: 100 });
    expect(await purge('365 days')).toBe(0);
    expect(await sessions()).toEqual([id]);
    expect(await purge('90 days')).toBe(2);
  });

  it('empties a session with many tokens over several bounded calls', async () => {
    const id = await session({ expiredDaysAgo: 91, rotations: 0 });
    await manyTokens(id, 250);
    expect(await purge('90 days', 100)).toBe(100);
    expect(await sessions()).toEqual([id]);
    expect(await purge('90 days', 100)).toBe(100);
    expect(await purge('90 days', 100)).toBe(51);
    expect(await purge('90 days', 100)).toBe(0);
    expect(await sessions()).toEqual([]);
  });

  it('clamps the batch limit to at least 100 sessions', async () => {
    await asSuper((c) =>
      c.query(
        `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at, last_used_at,
           expires_at, absolute_expires_at)
         SELECT uuidv7(), $1, 'manager_web', encode(sha256(convert_to('s' || g, 'UTF8')), 'hex'),
           now() - interval '200 days', now() - interval '200 days', now() - interval '100 days', now()
         FROM generate_series(1, 130) g`,
        [operatorId],
      ),
    );
    expect(await purge('90 days', 1)).toBe(100);
    expect(await purge('90 days', 1)).toBe(30);
  });

  it('does not wait for another run, and does not block a refresh of a live session', async () => {
    await session({ expiredDaysAgo: 91 });
    const live = await session({ expiredDaysAgo: -5 });
    await asApp(async (first) => {
      await first.query('BEGIN');
      expect(
        Number((await rowsOf(first, `SELECT purge_session_history('90 days', 5000) AS n`))[0]?.n),
      ).toBe(2);
      // The first run has not committed: the second skips its rows instead of waiting.
      await asApp(async (second) => {
        await second.query(`SET lock_timeout = '2s'`);
        expect(
          Number(
            (await rowsOf(second, `SELECT purge_session_history('90 days', 5000) AS n`))[0]?.n,
          ),
        ).toBe(0);
        await second.query(`UPDATE operator_sessions SET refresh_token_hash = $2 WHERE id = $1`, [
          live,
          token(),
        ]);
      });
      await first.query('COMMIT');
    });
    expect(await sessions()).toEqual([live]);
    expect(await tokensOf(live)).toBe(2);
  });

  it('leaves the audit log alone', async () => {
    const id = await session({ expiredDaysAgo: 91 });
    await asApp((c) =>
      c.query(
        `INSERT INTO audit_log (id, actor_type, action, entity_type, entity_id, app, occurred_at)
         VALUES ($1, 'system', 'operator_session.revoked', 'operator_session', $2, 'server', now())`,
        [randomUUID(), id],
      ),
    );
    expect(await purge()).toBe(2);
    const [row] = await asSuper((c) =>
      rowsOf(c, `SELECT count(*)::int AS n FROM audit_log WHERE entity_id = $1`, [id]),
    );
    expect(row).toEqual({ n: 1 });
  });

  it('works through the repository method', async () => {
    await session({ expiredDaysAgo: 91 });
    const live = await session({ expiredDaysAgo: -5 });
    const { logger } = captureLogger();
    const database = Database.fromConfig(
      loadConfig({ ...validEnv, DATABASE_URL: sandbox.appUrl() }),
      logger,
    );
    try {
      const run = () =>
        database.withTransaction({ isolation: 'read committed' }, (tx) =>
          sessionRepository.purgeEnded(tx, { batchLimit: 5000 }),
        );
      expect(await run()).toBe(2);
      expect(await run()).toBe(0);
      expect(await sessions()).toEqual([live]);
    } finally {
      await database.close();
    }
  });

  it('is the only way to delete: the application role has no DELETE or TRUNCATE', async () => {
    for (const table of ['operator_sessions', 'operator_session_retired_tokens']) {
      for (const statement of [`DELETE FROM ${table}`, `TRUNCATE ${table}`]) {
        expect(await asApp((c) => sqlStateOfFailure(c.query(statement)))).toBe('42501');
      }
    }
  });

  it.each(['operator_sessions', 'operator_session_retired_tokens'])(
    'makes the start-up check refuse when the application role may DELETE from %s',
    async (table) => {
      const files = await loadMigrationFiles(defaultMigrationsDir());
      const verdict = () =>
        asApp((c) =>
          assertReadyForService(c, files).then(
            () => 'ready',
            (err: unknown) => (err as { code: string }).code,
          ),
        );
      expect(await verdict()).toBe('ready');
      await asSuper((c) => c.query(`GRANT DELETE ON ${table} TO ${sandbox.appRole}`));
      try {
        expect(await verdict()).toBe('security_guards_unprotected');
      } finally {
        await asSuper((c) => c.query(`REVOKE DELETE ON ${table} FROM ${sandbox.appRole}`));
      }
      expect(await verdict()).toBe('ready');
    },
  );
});
