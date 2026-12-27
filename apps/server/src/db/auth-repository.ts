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
  /** The temporary password's deadline has passed, judged by the database clock (ADR 0020). */
  readonly temporaryPasswordExpired: boolean;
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
  temporaryPasswordExpired: sql<boolean>`coalesce(${operators.mustChangeBy} <= statement_timestamp(), false)`,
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

  /**
   * The database time of the last unlock of this name within the window, as text, or undefined.
   * It is used as the name of "the counting since that unlock", never compared with another time.
   */
  async lastUnlock(
    tx: Transaction,
    identifierHash: string,
    seconds: number,
  ): Promise<string | undefined> {
    const result = await tx.db.execute<{ at: string | null }>(sql`
      SELECT to_char(max(attempted_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
      FROM login_attempts
      WHERE kind = 'login' AND succeeded AND identifier_hash = ${identifierHash}
        AND ip = ${UNLOCK_IP}::inet
        AND attempted_at > clock_timestamp() - make_interval(secs => ${seconds})`);
    return result.rows[0]?.at ?? undefined;
  },

  /**
   * Whether the username band trip is already in the audit log for the window. After an unlock only
   * an entry that names that unlock counts. Which entry came first is not decided by
   * `occurred_at`, so a server clock that is set back changes nothing.
   */
  async bandTripRecorded(
    tx: Transaction,
    operatorId: string,
    seconds: number,
    unlock: string | undefined,
  ): Promise<boolean> {
    const sameUnlock =
      unlock === undefined ? sql`` : sql`AND changes -> 'afterUnlockAt' ->> 'new' = ${unlock}`;
    const result = await tx.db.execute<{ found: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM audit_log
        WHERE action = 'operator.login_throttle_user_band_tripped' AND entity_type = 'operator'
          AND entity_id = ${operatorId}
          AND occurred_at > clock_timestamp() - make_interval(secs => ${seconds})
          ${sameUnlock}) AS found`);
    return result.rows[0]?.found === true;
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

  /**
   * Takes the operator's password-change lock until the transaction ends and counts the window.
   * `failures` are the net wrong passwords (strikes minus refunds), `attempts` every strike
   * written. The caller decides and, under the same lock, writes the strike BEFORE the password is
   * checked, so parallel requests cannot all pass a check that none has counted yet. A strike whose
   * password turns out correct is cancelled with `refundPasswordChange` (a success row). A strike
   * left by a crashed request ages out with the window. The lock is never held while Argon2 runs.
   */
  async lockPasswordChanges(
    tx: Transaction,
    identifierHash: string,
    seconds: number,
  ): Promise<{ failures: number; attempts: number; retryAfterSeconds: number }> {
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
    return {
      failures: Number(row.fails) - Number(row.ok),
      attempts: Number(row.fails),
      retryAfterSeconds: Math.max(1, Math.min(seconds, Math.ceil(Number(row.wait ?? seconds)))),
    };
  },

  async addPasswordChangeStrike(
    tx: Transaction,
    identifierHash: string,
    ip: string,
  ): Promise<void> {
    await tx.db.execute(sql`
      INSERT INTO login_attempts (kind, identifier_hash, ip, succeeded, attempted_at)
      VALUES ('password_change', ${identifierHash}, ${ip}::inet, false, clock_timestamp())`);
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
