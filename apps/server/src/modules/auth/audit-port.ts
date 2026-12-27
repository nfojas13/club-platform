import type { Transaction } from '../../db/index.js';
import type { AuditActionDefinition } from '../audit/index.js';

/**
 * What the auth services need from the audit log: the shape of one entry. `AuthAuditWriter` turns
 * it into a call of the audit service (P1-11), which is the only writer of `audit_log`. The
 * allow-lists below are registered with the audit service when `AuthModule` starts.
 */
export interface AuditEntry {
  readonly action: string;
  readonly entity: { readonly type: string; readonly id: string };
  readonly actor: { readonly type: 'operator' | 'system'; readonly id?: string | null };
  readonly app: 'manager_web' | 'manager_mobile' | 'server';
  readonly reason?: string | null;
  /** Old and new value per field of the action's allow-list. Never a request body. */
  readonly changes?: Readonly<Record<string, { readonly old?: unknown; readonly new?: unknown }>>;
}

export interface AuditPort {
  /**
   * Writes in the caller's transaction, so the entry stays or goes with the change. A failure
   * poisons that transaction (P1-11): it can never commit afterwards, so a caller that must keep
   * other writes does not share a transaction with the audit.
   */
  record(tx: Transaction, entry: AuditEntry): Promise<unknown>;
}

export const AUDIT_PORT = Symbol('AUDIT_PORT');

const APP = { type: 'enum', values: ['manager_web', 'manager_mobile'] } as const;

/**
 * Failed and throttled logins are audited for an operator that exists. Attempts on an unknown name
 * stay in `login_attempts` only (ADR 0018, F4). No field holds a name, address, password or token.
 */
export const AUTH_AUDIT_ACTIONS: readonly AuditActionDefinition[] = [
  {
    action: 'operator.login_succeeded',
    entityType: 'operator',
    fields: {
      sessionId: { type: 'uuid' },
      app: APP,
      // 100 code points in the contract, up to 200 UTF-16 units as the audit counts.
      deviceLabel: { type: 'string', maxLength: 200 },
    },
  },
  {
    action: 'operator.login_failed',
    entityType: 'operator',
    fields: {
      cause: {
        type: 'enum',
        values: [
          'wrong_password',
          'disabled',
          'temporary_password_expired',
          'mobile_not_permitted',
        ],
      },
      attemptCount: { type: 'integer' },
      app: APP,
    },
  },
  {
    action: 'operator.login_throttled',
    entityType: 'operator',
    fields: { attemptCount: { type: 'integer' }, waitSeconds: { type: 'integer' }, app: APP },
  },
  {
    action: 'operator.login_throttle_user_band_tripped',
    entityType: 'operator',
    fields: {
      attemptCount: { type: 'integer' },
      app: APP,
      // The unlock the trip followed (a database time). Text, so that the microseconds stay.
      afterUnlockAt: { type: 'string', maxLength: 32 },
    },
  },
  { action: 'operator.login_unlocked', entityType: 'operator', fields: {} },
  {
    action: 'operator.password_changed',
    entityType: 'operator',
    fields: { credentialChanged: { type: 'boolean' }, mustChangePassword: { type: 'boolean' } },
  },
];
