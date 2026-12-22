import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Transaction } from './database.js';
import { branches, organization } from './schema/organization.js';
import {
  operatorAssignments,
  operators,
  permissionSetItems,
  permissionSets,
} from './schema/operators.js';
import { operatorSessions } from './schema/sessions.js';

/**
 * The only code that reads or writes the sign-in tables for the auth module: operators, their
 * sessions, `login_attempts` and the profile data. Rows come back as plain objects. The password
 * hash is returned to the auth service only; nothing here puts it in a log or a response.
 */

export interface OperatorRow {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  readonly passwordHash: string;
  readonly status: string;
  readonly mustChangePassword: boolean;
  readonly mustChangeBy: Date | null;
  readonly authVersion: number;
}

const operatorColumns = {
  id: operators.id,
  username: operators.username,
  displayName: operators.displayName,
  passwordHash: operators.passwordHash,
  status: operators.status,
  mustChangePassword: operators.mustChangePassword,
  mustChangeBy: operators.mustChangeBy,
  authVersion: operators.authVersion,
};

/** What the throttle needs, counted by the database clock. */
export interface AttemptStats {
  readonly now: Date;
  readonly pairFailures: number;
  readonly pairLastFailureAt: Date | null;
  readonly userFailures: number;
  readonly ipFailures: number;
}

export interface ThrottleWindows {
  readonly pairSeconds: number;
  readonly userSeconds: number;
  readonly ipSeconds: number;
}

/**
 * The address that marks an unlock by the owner in `login_attempts`: a success row for the name
 * from "every address". No client has it.
 */
export const UNLOCK_IP = '0.0.0.0';

type StatsRow = {
  now: Date | string;
  pair_failures: string | number;
  pair_last: Date | string | null;
  user_failures: string | number;
  ip_failures: string | number;
};

const asDate = (value: Date | string): Date => (value instanceof Date ? value : new Date(value));

export interface NewSession {
  readonly operatorId: string;
  readonly app: 'manager_web' | 'manager_mobile';
  readonly deviceLabel: string | null;
  readonly refreshTokenHash: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly absoluteExpiresAt: Date;
}

export interface SessionRow {
  readonly id: string;
  readonly operatorId: string;
  readonly app: string;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly passwordChangeFailures: number;
}

export interface ProfileData {
  readonly organization: {
    readonly name: string;
    readonly currency: string;
    readonly timeZone: string;
    readonly defaultLocale: string;
  };
  readonly assignments: readonly {
    readonly setId: string;
    readonly isOwnerSet: boolean;
    readonly branchId: string | null;
  }[];
  readonly items: readonly { readonly setId: string; readonly key: string }[];
  readonly branches: readonly {
    readonly id: string;
    readonly code: string;
    readonly name: string;
    readonly status: string;
    readonly version: number;
  }[];
}

export const authRepository = {
  async findOperatorByUsername(tx: Transaction, normalizedUsername: string) {
    const rows = await tx.db
      .select(operatorColumns)
      .from(operators)
      .where(sql`lower(${operators.username}) = ${normalizedUsername}`)
      .limit(1);
    return rows[0] satisfies OperatorRow | undefined;
  },

  async findOperatorById(tx: Transaction, id: string) {
    const rows = await tx.db
      .select(operatorColumns)
      .from(operators)
      .where(eq(operators.id, id))
      .limit(1);
    return rows[0] satisfies OperatorRow | undefined;
  },

  /** Re-reads the operator and takes a lock that a disable or a password change must wait for. */
  async lockOperatorShared(tx: Transaction, id: string): Promise<OperatorRow | undefined> {
    const rows = await tx.db
      .select(operatorColumns)
      .from(operators)
      .where(eq(operators.id, id))
      .limit(1)
      .for('share');
    return rows[0];
  },

  /** Takes the row lock a password change needs, so two changes cannot interleave. */
  async lockOperatorForUpdate(tx: Transaction, id: string): Promise<OperatorRow | undefined> {
    const rows = await tx.db
      .select(operatorColumns)
      .from(operators)
      .where(eq(operators.id, id))
      .limit(1)
      .for('update');
    return rows[0];
  },

  /** Serializes the decisions about one throttle key until the transaction ends. */
  async lockKey(tx: Transaction, key: string): Promise<void> {
    await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  },

  async attemptStats(
    tx: Transaction,
    identifierHash: string,
    ip: string,
    windows: ThrottleWindows,
  ): Promise<AttemptStats> {
    // Markers older than the window cannot matter, so the lookups are bounded by time (and by the
    // (identifier_hash, attempted_at) index).
    const unlockMarker = sql`(SELECT max(attempted_at) FROM login_attempts
      WHERE kind = 'login' AND succeeded AND identifier_hash = ${identifierHash} AND ip = ${UNLOCK_IP}::inet
        AND attempted_at > clock_timestamp() - make_interval(secs => ${windows.userSeconds}))`;
    // A success from this address, or an unlock, starts the count for the pair again.
    const pairMarker = sql`(SELECT max(attempted_at) FROM login_attempts
      WHERE kind = 'login' AND succeeded AND identifier_hash = ${identifierHash}
        AND ip IN (${ip}::inet, ${UNLOCK_IP}::inet)
        AND attempted_at > clock_timestamp() - make_interval(secs => ${windows.pairSeconds}))`;
    const result = await tx.db.execute<StatsRow>(sql`
      SELECT
        clock_timestamp() AS now,
        (SELECT count(*) FROM login_attempts
          WHERE kind = 'login' AND NOT succeeded AND identifier_hash = ${identifierHash} AND ip = ${ip}::inet
            AND attempted_at > greatest(clock_timestamp() - make_interval(secs => ${windows.pairSeconds}),
                                        coalesce(${pairMarker}, '-infinity'))) AS pair_failures,
        (SELECT max(attempted_at) FROM login_attempts
          WHERE kind = 'login' AND NOT succeeded AND identifier_hash = ${identifierHash} AND ip = ${ip}::inet
            AND attempted_at > greatest(clock_timestamp() - make_interval(secs => ${windows.pairSeconds}),
                                        coalesce(${pairMarker}, '-infinity'))) AS pair_last,
        (SELECT count(*) FROM login_attempts
          WHERE kind = 'login' AND NOT succeeded AND identifier_hash = ${identifierHash}
            AND attempted_at > greatest(clock_timestamp() - make_interval(secs => ${windows.userSeconds}),
                                        coalesce(${unlockMarker}, '-infinity'))) AS user_failures,
        (SELECT count(*) FROM login_attempts
          WHERE kind = 'login' AND NOT succeeded AND ip = ${ip}::inet
            AND attempted_at > clock_timestamp() - make_interval(secs => ${windows.ipSeconds})) AS ip_failures`);
    const row = result.rows[0];
    if (row === undefined) throw new Error('login statistics returned no row');
    return {
      now: asDate(row.now),
      pairFailures: Number(row.pair_failures),
      pairLastFailureAt: row.pair_last === null ? null : asDate(row.pair_last),
      userFailures: Number(row.user_failures),
      ipFailures: Number(row.ip_failures),
    };
  },

  async recordAttempt(
    tx: Transaction,
    attempt: { identifierHash: string; ip: string; succeeded: boolean },
  ): Promise<void> {
    await tx.db.execute(sql`
      INSERT INTO login_attempts (kind, identifier_hash, ip, succeeded, attempted_at)
      VALUES ('login', ${attempt.identifierHash}, ${attempt.ip}::inet, ${attempt.succeeded}, clock_timestamp())`);
  },

  async insertSession(tx: Transaction, session: NewSession): Promise<string> {
    const rows = await tx.db
      .insert(operatorSessions)
      .values({
        id: sql`uuidv7()`,
        operatorId: session.operatorId,
        app: session.app,
        deviceLabel: session.deviceLabel,
        refreshTokenHash: session.refreshTokenHash,
        createdAt: session.createdAt,
        lastUsedAt: session.createdAt,
        expiresAt: session.expiresAt,
        absoluteExpiresAt: session.absoluteExpiresAt,
      })
      .returning({ id: operatorSessions.id });
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('session insert returned no row');
    return id;
  },

  /** Audit rows of one action about one entity in the last seconds (they are only read here). */
  async countAuditRows(
    tx: Transaction,
    action: string,
    entityId: string,
    seconds: number,
  ): Promise<number> {
    const result = await tx.db.execute<{ n: string | number }>(sql`
      SELECT count(*) AS n FROM audit_log
      WHERE action = ${action} AND entity_type = 'operator' AND entity_id = ${entityId}
        AND occurred_at > clock_timestamp() - make_interval(secs => ${seconds})`);
    return Number(result.rows[0]?.n ?? 0);
  },

  /** Live sessions of an operator, oldest first. */
  async liveSessionIds(tx: Transaction, operatorId: string, now: Date): Promise<string[]> {
    const rows = await tx.db
      .select({ id: operatorSessions.id })
      .from(operatorSessions)
      .where(
        and(
          eq(operatorSessions.operatorId, operatorId),
          isNull(operatorSessions.revokedAt),
          sql`${operatorSessions.expiresAt} > ${now}`,
        ),
      )
      .orderBy(operatorSessions.createdAt, operatorSessions.id);
    return rows.map((r) => r.id);
  },

  async findSession(tx: Transaction, id: string): Promise<SessionRow | undefined> {
    const rows = await tx.db
      .select({
        id: operatorSessions.id,
        operatorId: operatorSessions.operatorId,
        app: operatorSessions.app,
        expiresAt: operatorSessions.expiresAt,
        revokedAt: operatorSessions.revokedAt,
        passwordChangeFailures: operatorSessions.passwordChangeFailures,
      })
      .from(operatorSessions)
      .where(eq(operatorSessions.id, id))
      .limit(1);
    return rows[0];
  },

  /** Sets the new hash only while the stored one is still the one that was checked. */
  async replacePasswordHash(
    tx: Transaction,
    change: {
      operatorId: string;
      expectedHash: string;
      newHash: string;
      clearMustChange: boolean;
    },
  ): Promise<boolean> {
    const rows = await tx.db
      .update(operators)
      .set({
        passwordHash: change.newHash,
        ...(change.clearMustChange ? { mustChangePassword: false, mustChangeBy: null } : {}),
      })
      .where(
        and(eq(operators.id, change.operatorId), eq(operators.passwordHash, change.expectedHash)),
      )
      .returning({ id: operators.id });
    return rows.length === 1;
  },

  /**
   * Only inside a transaction that is about to change the password. `is_local` is true, so the
   * setting ends with the transaction and a pooled connection never carries it over.
   */
  async keepSessionDuringPasswordChange(tx: Transaction, sessionId: string): Promise<void> {
    await tx.db.execute(sql`SELECT set_config('club.keep_session', ${sessionId}, true)`);
  },

  /** Counts a wrong current password on the session. Returns the new count. */
  async addPasswordChangeFailure(tx: Transaction, sessionId: string): Promise<number> {
    const rows = await tx.db
      .update(operatorSessions)
      .set({ passwordChangeFailures: sql`${operatorSessions.passwordChangeFailures} + 1` })
      .where(and(eq(operatorSessions.id, sessionId), isNull(operatorSessions.revokedAt)))
      .returning({ failures: operatorSessions.passwordChangeFailures });
    return rows[0]?.failures ?? 0;
  },

  async resetPasswordChangeFailures(tx: Transaction, sessionId: string): Promise<void> {
    await tx.db
      .update(operatorSessions)
      .set({ passwordChangeFailures: 0 })
      .where(and(eq(operatorSessions.id, sessionId), isNull(operatorSessions.revokedAt)));
  },

  async revokeSession(tx: Transaction, sessionId: string, reason: string): Promise<void> {
    await tx.db
      .update(operatorSessions)
      .set({ revokedAt: sql`now()`, revokedReason: reason })
      .where(and(eq(operatorSessions.id, sessionId), isNull(operatorSessions.revokedAt)));
  },

  /**
   * Reserves one wrong-current-password attempt for an operator, atomically: under an advisory lock
   * it counts the net failures of the window and, below the limit, writes the strike at once, before
   * the password is checked. So parallel requests cannot all pass a check that none has counted yet.
   * A strike whose password turns out correct is cancelled with `refundPasswordChange` (a success
   * row; the net count is failures minus successes). A strike left by a crashed request ages out
   * with the window. The lock is held for these statements only, never while Argon2 runs.
   */
  async reservePasswordChange(
    tx: Transaction,
    identifierHash: string,
    ip: string,
    limit: number,
    seconds: number,
  ): Promise<{ reserved: true } | { reserved: false; retryAfterSeconds: number }> {
    await tx.db.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'pwchange:' + identifierHash}, 0))`,
    );
    const result = await tx.db.execute<{
      fails: string | number;
      ok: string | number;
      wait: string | number | null;
    }>(sql`
      SELECT count(*) FILTER (WHERE NOT succeeded) AS fails,
             count(*) FILTER (WHERE succeeded) AS ok,
             extract(epoch FROM (min(attempted_at) FILTER (WHERE NOT succeeded)
               + make_interval(secs => ${seconds}) - clock_timestamp())) AS wait
      FROM login_attempts
      WHERE kind = 'password_change' AND identifier_hash = ${identifierHash}
        AND attempted_at > clock_timestamp() - make_interval(secs => ${seconds})`);
    const row = result.rows[0];
    if (row === undefined) throw new Error('failure count returned no row');
    if (Number(row.fails) - Number(row.ok) >= limit) {
      return {
        reserved: false,
        retryAfterSeconds: Math.max(1, Math.min(seconds, Math.ceil(Number(row.wait ?? seconds)))),
      };
    }
    await tx.db.execute(sql`
      INSERT INTO login_attempts (kind, identifier_hash, ip, succeeded, attempted_at)
      VALUES ('password_change', ${identifierHash}, ${ip}::inet, false, clock_timestamp())`);
    return { reserved: true };
  },

  /** Cancels one reserved strike: the current password was right (or could not be checked). */
  async refundPasswordChange(tx: Transaction, identifierHash: string, ip: string): Promise<void> {
    await tx.db.execute(sql`
      INSERT INTO login_attempts (kind, identifier_hash, ip, succeeded, attempted_at)
      VALUES ('password_change', ${identifierHash}, ${ip}::inet, true, clock_timestamp())`);
  },

  /** True when the operator holds the system Owner set for all branches. */
  async holdsOwnerSet(tx: Transaction, operatorId: string): Promise<boolean> {
    const rows = await tx.db
      .select({ id: operatorAssignments.id })
      .from(operatorAssignments)
      .innerJoin(permissionSets, eq(permissionSets.id, operatorAssignments.permissionSetId))
      .where(
        and(
          eq(operatorAssignments.operatorId, operatorId),
          isNull(operatorAssignments.branchId),
          eq(permissionSets.systemKey, 'owner'),
        ),
      )
      .limit(1);
    return rows.length > 0;
  },

  async profileData(tx: Transaction, operatorId: string): Promise<ProfileData> {
    const orgRows = await tx.db
      .select({
        name: organization.name,
        currency: organization.currency,
        timeZone: organization.timeZone,
        defaultLocale: organization.defaultLocale,
      })
      .from(organization)
      .limit(1);
    const org = orgRows[0];
    if (org === undefined) throw new Error('the organization row is missing');
    const assignmentRows = await tx.db
      .select({
        setId: operatorAssignments.permissionSetId,
        systemKey: permissionSets.systemKey,
        branchId: operatorAssignments.branchId,
      })
      .from(operatorAssignments)
      .innerJoin(permissionSets, eq(permissionSets.id, operatorAssignments.permissionSetId))
      .where(eq(operatorAssignments.operatorId, operatorId));
    const items = await tx.db
      .select({ setId: permissionSetItems.permissionSetId, key: permissionSetItems.permissionKey })
      .from(permissionSetItems)
      .innerJoin(
        operatorAssignments,
        and(
          eq(operatorAssignments.permissionSetId, permissionSetItems.permissionSetId),
          eq(operatorAssignments.operatorId, operatorId),
        ),
      );
    const branchRows = await tx.db
      .select({
        id: branches.id,
        code: branches.code,
        name: branches.name,
        status: branches.status,
        version: branches.version,
      })
      .from(branches)
      .orderBy(sql`${branches.code} COLLATE "C"`);
    return {
      organization: org,
      assignments: assignmentRows.map((r) => ({
        setId: r.setId,
        isOwnerSet: r.systemKey === 'owner',
        branchId: r.branchId,
      })),
      items,
      branches: branchRows,
    };
  },
};
