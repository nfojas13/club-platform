import { sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './database.js';

/**
 * The only code that reads or writes `operator_sessions` and `operator_session_retired_tokens`
 * for the session module (ADR 0018). Rules it keeps, and the database enforces:
 *  - one row per refresh-token family; `id` is the JWT `sid` and never changes;
 *  - a rotation is one conditional UPDATE; the database files the old hash in the retired table
 *    (this code never inserts there);
 *  - revocation is one-way; times only move forward;
 *  - nothing is deleted here: ended sessions go through `purge_session_history` (`purgeEnded`).
 *
 * All times come from PostgreSQL (`statement_timestamp()`), never from the application clock, so
 * that every node and the retired-token timestamps use the same clock. Timestamps are returned as
 * UTC text with six fraction digits, so that nothing is lost in a cursor or a response.
 */

export type SessionApp = 'manager_web' | 'manager_mobile';

const TS_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const iso = (column: string): SQL => sql.raw(`to_char(${column} AT TIME ZONE 'UTC', ${TS_FORMAT})`);

/** Seconds as a PostgreSQL interval. */
const seconds = (value: number): SQL => sql`make_interval(secs => ${value}::double precision)`;
const NOW = sql.raw('statement_timestamp()');

export interface SessionTimes {
  readonly expiresAt: string;
  readonly absoluteExpiresAt: string;
}

export interface RotatedSession extends SessionTimes {
  /** Seconds until `expiresAt`, from the database clock: the cookie's Max-Age. */
  readonly expiresInSeconds: number;
  readonly id: string;
  readonly operatorId: string;
  readonly app: SessionApp;
  readonly authVersion: number;
  readonly mustChangePassword: boolean;
  /** The temporary password's deadline has passed (database clock). */
  readonly temporaryPasswordExpired: boolean;
}

export interface LockedSession {
  readonly id: string;
  readonly operatorId: string;
  readonly app: SessionApp;
  readonly currentHash: string;
  readonly revoked: boolean;
  readonly live: boolean;
  readonly operatorActive: boolean;
}

export interface RetiredStanding {
  readonly isLatest: boolean;
  readonly withinGrace: boolean;
}

export interface OwnSessionRow extends SessionTimes {
  readonly id: string;
  readonly app: SessionApp;
  readonly deviceLabel: string | null;
  readonly createdAt: string;
  readonly lastUsedAt: string;
}

interface Rows<T> {
  readonly rows: T[];
}

const rowsOf = <T>(result: unknown): T[] => (result as Rows<T>).rows;
const first = <T>(result: unknown): T | undefined => rowsOf<T>(result)[0];

interface RotatedRaw {
  id: string;
  operator_id: string;
  app: SessionApp;
  expires_at: string;
  absolute_expires_at: string;
  expires_in_seconds: number;
  auth_version: number;
  must_change_password: boolean;
  temporary_password_expired: boolean;
}

const toRotated = (r: RotatedRaw): RotatedSession => ({
  id: r.id,
  operatorId: r.operator_id,
  app: r.app,
  expiresAt: r.expires_at,
  expiresInSeconds: r.expires_in_seconds,
  absoluteExpiresAt: r.absolute_expires_at,
  authVersion: r.auth_version,
  mustChangePassword: r.must_change_password,
  temporaryPasswordExpired: r.temporary_password_expired,
});

const ROTATED_COLUMNS = sql`
  s.id, s.operator_id, s.app, ${iso('s.expires_at')} AS expires_at,
  ${iso('s.absolute_expires_at')} AS absolute_expires_at,
  floor(extract(epoch FROM (s.expires_at - ${NOW})))::int AS expires_in_seconds,
  o.auth_version, o.must_change_password,
  coalesce(o.must_change_by <= ${NOW}, false) AS temporary_password_expired`;

/** How long an ended session is kept. The database refuses to go lower (migration 0010). */
export const SESSION_HISTORY_RETENTION_DAYS = 90;

export const sessionRepository = {
  /**
   * One batch of `purge_session_history`: sessions that ended (revoked or expired) more than
   * `retentionDays` ago, with their retired tokens. Never a live session. `batchLimit` (100 to 50000)
   * bounds the tokens and the sessions of one call. Returns the rows removed; call again, each time in
   * a new transaction, until it returns 0.
   */
  async purgeEnded(
    tx: Transaction,
    options: { readonly batchLimit: number; readonly retentionDays?: number },
  ): Promise<number> {
    const days = options.retentionDays ?? SESSION_HISTORY_RETENTION_DAYS;
    const row = first<{ removed: string }>(
      await tx.db.execute(sql`
        SELECT purge_session_history(make_interval(days => ${days}),
                                     ${options.batchLimit}::int)::text AS removed`),
    );
    return Number(row?.removed ?? 0);
  },

  /** A new family. The database refuses it for an operator that is not active (CG004). */
  async createFamily(
    tx: Transaction,
    input: {
      readonly id: string;
      readonly operatorId: string;
      readonly app: SessionApp;
      readonly deviceLabel: string | null;
      readonly tokenHash: string;
      readonly idleSeconds: number;
      readonly absoluteSeconds: number;
    },
  ): Promise<
    SessionTimes & {
      readonly expiresInSeconds: number;
      readonly authVersion: number;
      readonly mustChangePassword: boolean;
    }
  > {
    const inserted = await tx.db.execute(sql`
      INSERT INTO operator_sessions (id, operator_id, app, device_label, refresh_token_hash,
        created_at, last_used_at, expires_at, absolute_expires_at)
      VALUES (${input.id}, ${input.operatorId}, ${input.app}, ${input.deviceLabel}, ${input.tokenHash},
        ${NOW}, ${NOW},
        least(${NOW} + ${seconds(input.idleSeconds)}, ${NOW} + ${seconds(input.absoluteSeconds)}),
        ${NOW} + ${seconds(input.absoluteSeconds)})
      RETURNING ${iso('expires_at')} AS expires_at, ${iso('absolute_expires_at')} AS absolute_expires_at,
        floor(extract(epoch FROM (expires_at - ${NOW})))::int AS expires_in_seconds`);
    const times = first<{
      expires_at: string;
      absolute_expires_at: string;
      expires_in_seconds: number;
    }>(inserted);
    const operator = first<{ auth_version: number; must_change_password: boolean }>(
      await tx.db.execute(
        sql`SELECT auth_version, must_change_password FROM operators WHERE id = ${input.operatorId}`,
      ),
    );
    if (times === undefined || operator === undefined) throw new Error('session not created');
    return {
      expiresAt: times.expires_at,
      expiresInSeconds: times.expires_in_seconds,
      absoluteExpiresAt: times.absolute_expires_at,
      authVersion: operator.auth_version,
      mustChangePassword: operator.must_change_password,
    };
  },

  /**
   * Rotation (ADR 0018): one conditional UPDATE. Zero rows means the hash is not the current one of
   * a live session of this app and an active operator. Two parallel rotations of the same token end
   * with one winner: the second waits for the row lock and its WHERE no longer matches.
   */
  async rotateCurrent(
    tx: Transaction,
    input: {
      readonly oldHash: string;
      readonly newHash: string;
      readonly app: SessionApp;
      readonly idleSeconds: number;
      /** A family rotates at most once per this many seconds (0 = no limit). Grace rotations are exempt. */
      readonly minIntervalSeconds: number;
    },
  ): Promise<RotatedSession | undefined> {
    const result = await tx.db.execute(sql`
      UPDATE operator_sessions s
      SET refresh_token_hash = ${input.newHash},
          last_used_at = greatest(${NOW}, s.last_used_at),
          expires_at = least(greatest(${NOW}, s.last_used_at) + ${seconds(input.idleSeconds)}, s.absolute_expires_at)
      FROM operators o
      WHERE s.refresh_token_hash = ${input.oldHash}
        AND s.revoked_at IS NULL
        AND s.expires_at > ${NOW}
        AND s.last_used_at <= ${NOW} - ${seconds(input.minIntervalSeconds)}
        AND s.app = ${input.app}
        AND o.id = s.operator_id
        AND o.status = 'active'
      RETURNING ${ROTATED_COLUMNS}`);
    const row = first<RotatedRaw>(result);
    return row === undefined ? undefined : toRotated(row);
  },

  /**
   * The session whose CURRENT token this is, in any state. `retryAfterSeconds` is set when the
   * only thing wrong is that the family rotated less than `minIntervalSeconds` ago (the token was
   * not consumed and the caller may retry).
   */
  async inspectCurrent(
    tx: Transaction,
    input: { readonly hash: string; readonly app: SessionApp; readonly minIntervalSeconds: number },
  ): Promise<{ id: string; retryAfterSeconds?: number } | undefined> {
    const row = first<{ id: string; retry_after: number | null }>(
      await tx.db.execute(sql`
        SELECT s.id,
               CASE WHEN s.revoked_at IS NULL AND s.expires_at > ${NOW} AND s.app = ${input.app}
                         AND o.status = 'active'
                         AND s.last_used_at > ${NOW} - ${seconds(input.minIntervalSeconds)}
                    THEN greatest(1, ceil(extract(epoch FROM (s.last_used_at + ${seconds(input.minIntervalSeconds)} - ${NOW}))))::int
               END AS retry_after
        FROM operator_sessions s JOIN operators o ON o.id = s.operator_id
        WHERE s.refresh_token_hash = ${input.hash}`),
    );
    if (row === undefined) return undefined;
    return row.retry_after === null
      ? { id: row.id }
      : { id: row.id, retryAfterSeconds: row.retry_after };
  },

  /** The session whose CURRENT token this is, in any state (live, revoked, expired). */
  async findByCurrentHash(tx: Transaction, hash: string): Promise<{ id: string } | undefined> {
    return first<{ id: string }>(
      await tx.db.execute(sql`SELECT id FROM operator_sessions WHERE refresh_token_hash = ${hash}`),
    );
  },

  /** The session that once held this token and replaced it. */
  async findByRetiredHash(tx: Transaction, hash: string): Promise<{ id: string } | undefined> {
    return first<{ id: string }>(
      await tx.db.execute(
        sql`SELECT session_id AS id FROM operator_session_retired_tokens WHERE token_hash = ${hash}`,
      ),
    );
  },

  /** Takes the row lock that serializes everything that happens to one family. */
  async lockSession(tx: Transaction, id: string): Promise<LockedSession | undefined> {
    const row = first<{
      id: string;
      operator_id: string;
      app: SessionApp;
      refresh_token_hash: string;
      revoked: boolean;
      live: boolean;
      operator_active: boolean;
    }>(
      await tx.db.execute(sql`
        SELECT s.id, s.operator_id, s.app, s.refresh_token_hash,
               s.revoked_at IS NOT NULL AS revoked,
               s.expires_at > ${NOW} AS live,
               o.status = 'active' AS operator_active
        FROM operator_sessions s JOIN operators o ON o.id = s.operator_id
        WHERE s.id = ${id}
        FOR UPDATE OF s`),
    );
    return row === undefined
      ? undefined
      : {
          id: row.id,
          operatorId: row.operator_id,
          app: row.app,
          currentHash: row.refresh_token_hash,
          revoked: row.revoked,
          live: row.live,
          operatorActive: row.operator_active,
        };
  },

  /** Is this retired token the most recent one of its family, and was it retired recently? */
  async retiredStanding(
    tx: Transaction,
    hash: string,
    graceSeconds: number,
  ): Promise<RetiredStanding | undefined> {
    const row = first<{ is_latest: boolean; within_grace: boolean }>(
      await tx.db.execute(sql`
        SELECT NOT EXISTS (
                 SELECT 1 FROM operator_session_retired_tokens n
                 WHERE n.session_id = r.session_id AND n.retired_at > r.retired_at) AS is_latest,
               r.retired_at > ${NOW} - ${seconds(graceSeconds)} AS within_grace
        FROM operator_session_retired_tokens r
        WHERE r.token_hash = ${hash}`),
    );
    return row === undefined
      ? undefined
      : { isLatest: row.is_latest, withinGrace: row.within_grace };
  },

  /**
   * Rotation of the family's current token when the caller presented the previous (retired) one
   * inside the grace rule. The caller holds the row lock (`lockSession`) and passes the hash it read
   * under it, so this is still one conditional UPDATE and cannot rotate a token that moved on.
   */
  async rotateUnderLock(
    tx: Transaction,
    input: {
      readonly sessionId: string;
      readonly expectedCurrentHash: string;
      readonly newHash: string;
      readonly idleSeconds: number;
    },
  ): Promise<RotatedSession | undefined> {
    const result = await tx.db.execute(sql`
      UPDATE operator_sessions s
      SET refresh_token_hash = ${input.newHash},
          last_used_at = greatest(${NOW}, s.last_used_at),
          expires_at = least(greatest(${NOW}, s.last_used_at) + ${seconds(input.idleSeconds)}, s.absolute_expires_at)
      FROM operators o
      WHERE s.id = ${input.sessionId}
        AND s.refresh_token_hash = ${input.expectedCurrentHash}
        AND s.revoked_at IS NULL
        AND s.expires_at > ${NOW}
        AND o.id = s.operator_id
        AND o.status = 'active'
      RETURNING ${ROTATED_COLUMNS}`);
    const row = first<RotatedRaw>(result);
    return row === undefined ? undefined : toRotated(row);
  },

  /**
   * Ends a family. One-way: a session that is already revoked is left alone. True when this call
   * revoked it. `operatorId` restricts the call to the caller's own sessions.
   */
  async revoke(
    tx: Transaction,
    input: { readonly id: string; readonly reason: string; readonly operatorId?: string },
  ): Promise<{ operatorId: string; app: SessionApp } | undefined> {
    const owner =
      input.operatorId === undefined ? sql`` : sql`AND operator_id = ${input.operatorId}`;
    const row = first<{ operator_id: string; app: SessionApp }>(
      await tx.db.execute(sql`
        UPDATE operator_sessions
        SET revoked_at = ${NOW}, revoked_reason = ${input.reason}
        WHERE id = ${input.id} AND revoked_at IS NULL AND expires_at > ${NOW} ${owner}
        RETURNING operator_id, app`),
    );
    return row === undefined ? undefined : { operatorId: row.operator_id, app: row.app };
  },

  /** Reuse of a retired token: revokes the family, if it is still live (an ended one needs nothing). */
  async revokeFamilyForReuse(
    tx: Transaction,
    id: string,
  ): Promise<{ operatorId: string; app: SessionApp } | undefined> {
    return this.revoke(tx, { id, reason: 'refresh_reuse_detected' });
  },

  /**
   * Keeps at most `keep` live sessions of an operator: the oldest ones end (reason
   * `session_limit`). The caller holds the operator row lock, so two logins cannot race past the cap.
   * Returns how many this call ended (a session ended meanwhile by someone else is not counted).
   */
  async revokeOldestLive(
    tx: Transaction,
    input: { readonly operatorId: string; readonly keep: number },
  ): Promise<number> {
    const rows = rowsOf<{ id: string }>(
      await tx.db.execute(sql`
        UPDATE operator_sessions SET revoked_at = ${NOW}, revoked_reason = 'session_limit'
        WHERE id IN (
          SELECT id FROM (
            SELECT id, row_number() OVER (ORDER BY created_at DESC, id DESC) AS rn
            FROM operator_sessions
            WHERE operator_id = ${input.operatorId} AND revoked_at IS NULL AND expires_at > ${NOW}
          ) live WHERE rn > ${input.keep}
        )
          -- A session that a concurrent sign-out ended after the list above was read is skipped, not
          -- updated again: revocation is one-way and the guard trigger refuses it (CG004).
          AND revoked_at IS NULL
        RETURNING id`),
    );
    return rows.length;
  },

  /** Revokes every live session of an operator (optionally one app only). Returns the ids. */
  async revokeAllOfOperator(
    tx: Transaction,
    input: { readonly operatorId: string; readonly reason: string; readonly app?: SessionApp },
  ): Promise<string[]> {
    const app = input.app === undefined ? sql`` : sql`AND app = ${input.app}`;
    const rows = rowsOf<{ id: string }>(
      await tx.db.execute(sql`
        UPDATE operator_sessions
        SET revoked_at = ${NOW}, revoked_reason = ${input.reason}
        WHERE operator_id = ${input.operatorId} AND revoked_at IS NULL AND expires_at > ${NOW} ${app}
        RETURNING id`),
    );
    return rows.map((r) => r.id);
  },

  /**
   * True when the operator holds `mobile.use` in some assignment (the Owner set holds all). An
   * assignment of an archived branch grants nothing (ADR 0017), as at login.
   */
  async hasMobileUse(tx: Transaction, operatorId: string): Promise<boolean> {
    const row = first<{ ok: boolean }>(
      await tx.db.execute(sql`
        SELECT EXISTS (
          SELECT 1 FROM operator_assignments a
          JOIN permission_sets ps ON ps.id = a.permission_set_id
          WHERE a.operator_id = ${operatorId}
            AND (a.branch_id IS NULL OR EXISTS (
              SELECT 1 FROM branches b WHERE b.id = a.branch_id AND b.status = 'active'))
            AND (ps.system_key = 'owner' OR EXISTS (
              SELECT 1 FROM permission_set_items i
              WHERE i.permission_set_id = ps.id AND i.permission_key = 'mobile.use'))) AS ok`),
    );
    return row?.ok === true;
  },

  /** The live sessions of one operator, newest first. No hash is ever selected. */
  async listOwn(
    tx: Transaction,
    input: {
      readonly operatorId: string;
      readonly limit: number;
      readonly after?: { readonly createdAt: string; readonly id: string };
    },
  ): Promise<OwnSessionRow[]> {
    const after =
      input.after === undefined
        ? sql``
        : sql`AND (created_at, id) < (${input.after.createdAt}::timestamptz, ${input.after.id}::uuid)`;
    const rows = rowsOf<{
      id: string;
      app: SessionApp;
      device_label: string | null;
      created_at: string;
      last_used_at: string;
      expires_at: string;
      absolute_expires_at: string;
    }>(
      await tx.db.execute(sql`
        SELECT id, app, device_label, ${iso('created_at')} AS created_at,
               ${iso('last_used_at')} AS last_used_at, ${iso('expires_at')} AS expires_at,
               ${iso('absolute_expires_at')} AS absolute_expires_at
        FROM operator_sessions
        WHERE operator_id = ${input.operatorId} AND revoked_at IS NULL AND expires_at > ${NOW} ${after}
        ORDER BY created_at DESC, id DESC
        LIMIT ${input.limit}`),
    );
    return rows.map((r) => ({
      id: r.id,
      app: r.app,
      deviceLabel: r.device_label,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
      expiresAt: r.expires_at,
      absoluteExpiresAt: r.absolute_expires_at,
    }));
  },

  /**
   * Change of the signed-in operator's own password (ADR 0018). The session that asked stays; every
   * other session of the operator is revoked by the database trigger. `club.keep_session` is set
   * with is_local = true, so it ends with this transaction and never reaches a pooled connection.
   * `auth_version` rises by itself (trigger), so the caller must issue a new access token.
   * Returns the new `auth_version`, or undefined when the session is not a live session of the
   * operator (nothing is changed then).
   */
  async changeOwnPassword(
    tx: Transaction,
    input: {
      readonly operatorId: string;
      readonly sessionId: string;
      readonly passwordHash: string;
      /** Only replace while the stored hash is still this one (a hash upgrade at login). */
      readonly expectedHash?: string;
      /** False for a hash upgrade at login: the operator still has to change the password. */
      readonly clearMustChange: boolean;
    },
  ): Promise<number | undefined> {
    // Same lock order as disabling: operator row first.
    await tx.db.execute(sql`SELECT id FROM operators WHERE id = ${input.operatorId} FOR UPDATE`);
    const live = first<{ id: string }>(
      await tx.db.execute(sql`
        SELECT id FROM operator_sessions
        WHERE id = ${input.sessionId} AND operator_id = ${input.operatorId}
          AND revoked_at IS NULL AND expires_at > ${NOW}`),
    );
    if (live === undefined) return undefined;
    await tx.db.execute(sql`SELECT set_config('club.keep_session', ${input.sessionId}, true)`);
    const expected =
      input.expectedHash === undefined ? sql`` : sql`AND password_hash = ${input.expectedHash}`;
    const clear = input.clearMustChange
      ? sql`, must_change_password = false, must_change_by = NULL`
      : sql``;
    const row = first<{ auth_version: number }>(
      await tx.db.execute(sql`
        UPDATE operators
        SET password_hash = ${input.passwordHash}, version = version + 1 ${clear}
        WHERE id = ${input.operatorId} AND status = 'active' ${expected}
        RETURNING auth_version`),
    );
    return row?.auth_version;
  },
};
