import { sql } from 'drizzle-orm';
import type { Transaction } from './database.js';

/**
 * The PC settings of a branch (P2-08). The staff code hash leaves here for the check and nowhere
 * else: never into a response, a log or the audit.
 */
export interface PcSettingsRow {
  readonly guestSignInEnabled: boolean;
  readonly offlineTimeoutSeconds: number;
  readonly staffCodeHash: string | null;
  readonly defaultHostGroupId: string | null;
  readonly version: number;
}

/** A branch without a row has these (the column defaults). */
export const DEFAULT_PC_SETTINGS: PcSettingsRow = {
  guestSignInEnabled: true,
  offlineTimeoutSeconds: 180,
  staffCodeHash: null,
  defaultHostGroupId: null,
  version: 1,
};

/** Which wrong staff codes a limit counts: those of one PC, or (no PC) of the whole branch. */
export interface WrongTries {
  readonly identifierHash: string;
  readonly deviceId?: string;
  readonly max: number;
  readonly windowSeconds: number;
}

export const pcSettingsRepository = {
  async find(tx: Transaction, branchId: string): Promise<PcSettingsRow> {
    const res = await tx.db.execute<PcSettingsRow & Record<string, unknown>>(
      sql`SELECT guest_sign_in_enabled AS "guestSignInEnabled",
              offline_timeout_seconds AS "offlineTimeoutSeconds",
              staff_code_hash AS "staffCodeHash",
              default_host_group_id AS "defaultHostGroupId", version AS "version"
          FROM branch_pc_settings WHERE branch_id = ${branchId}`,
    );
    return res.rows[0] ?? DEFAULT_PC_SETTINGS;
  },

  /** The whole row. The caller holds the management lock: there is no other writer. */
  async save(tx: Transaction, branchId: string, row: PcSettingsRow): Promise<void> {
    await tx.db.execute(
      sql`INSERT INTO branch_pc_settings (branch_id, guest_sign_in_enabled, offline_timeout_seconds,
              staff_code_hash, default_host_group_id, version)
          VALUES (${branchId}, ${row.guestSignInEnabled}, ${row.offlineTimeoutSeconds},
              ${row.staffCodeHash}, ${row.defaultHostGroupId}, ${row.version})
          ON CONFLICT (branch_id) DO UPDATE SET
              guest_sign_in_enabled = excluded.guest_sign_in_enabled,
              offline_timeout_seconds = excluded.offline_timeout_seconds,
              staff_code_hash = excluded.staff_code_hash,
              default_host_group_id = excluded.default_host_group_id,
              version = excluded.version`,
    );
  },

  /** True when the group is one of the branch; it cannot be deleted until the transaction ends. */
  async lockHostGroup(tx: Transaction, branchId: string, groupId: string): Promise<boolean> {
    const res = await tx.db.execute(
      sql`SELECT 1 FROM host_groups WHERE id = ${groupId} AND branch_id = ${branchId}
          FOR KEY SHARE`,
    );
    return res.rows.length === 1;
  },

  /**
   * Undefined while fewer than `max` wrong codes are inside the window; else the seconds until that
   * is true again. By the database clock.
   */
  async staffCodeWait(tx: Transaction, tries: WrongTries): Promise<number | undefined> {
    const device = tries.deviceId === undefined ? sql`` : sql`AND device_id = ${tries.deviceId}`;
    const res = await tx.db.execute<{ wait: number }>(
      sql`SELECT ceil(extract(epoch FROM attempted_at
                + make_interval(secs => ${tries.windowSeconds}) - statement_timestamp()))::int AS "wait"
          FROM login_attempts
          WHERE kind = 'staff_unlock' AND identifier_hash = ${tries.identifierHash}
            AND NOT succeeded ${device}
            AND attempted_at > statement_timestamp() - make_interval(secs => ${tries.windowSeconds})
          ORDER BY attempted_at DESC OFFSET ${tries.max - 1} LIMIT 1`,
    );
    const wait = res.rows[0]?.wait;
    return wait === undefined ? undefined : Math.max(1, wait);
  },

  async recordStaffCodeTry(
    tx: Transaction,
    row: { identifierHash: string; ip: string; deviceId: string; succeeded: boolean },
  ): Promise<void> {
    await tx.db.execute(
      sql`INSERT INTO login_attempts (kind, identifier_hash, ip, succeeded, device_id)
          VALUES ('staff_unlock', ${row.identifierHash}, ${row.ip}::inet, ${row.succeeded},
              ${row.deviceId})`,
    );
  },
};
