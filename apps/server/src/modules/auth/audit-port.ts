import type { Transaction } from '../../db/index.js';

/**
 * What the auth module needs from the audit log. The shape is that of `AuditService.record` of
 * P1-11, so after the merge `AuthModule` provides `{ provide: AUDIT_PORT, useExisting: AuditService }`,
 * registers `AUTH_AUDIT_ACTIONS` in its `AuditActionRegistry` and `inline-audit-writer.ts` is deleted.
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
  /** Writes in the caller's transaction, so the entry stays or goes with the change. */
  record(tx: Transaction, entry: AuditEntry): Promise<unknown>;
}

export const AUDIT_PORT = Symbol('AUDIT_PORT');

export type FieldSpec =
  | { readonly type: 'string'; readonly maxLength: number }
  | { readonly type: 'enum'; readonly values: readonly string[] }
  | { readonly type: 'uuid' }
  | { readonly type: 'number' }
  | { readonly type: 'boolean' };

/** Same shape as `AuditActionDefinition` of P1-11. Field names follow the key rules of ADR 0018. */
export interface AuditActionSpec {
  readonly action: string;
  readonly entityType: string;
  readonly fields: Readonly<Record<string, FieldSpec>>;
}

const APP = { type: 'enum', values: ['manager_web', 'manager_mobile'] } as const;

/**
 * Failed and throttled logins are audited for an operator that exists. Attempts on an unknown name
 * stay in `login_attempts` only (ADR 0018, F4). No field holds a name, address, password or token.
 */
export const AUTH_AUDIT_ACTIONS: readonly AuditActionSpec[] = [
  {
    action: 'operator.login_succeeded',
    entityType: 'operator',
    fields: {
      sessionId: { type: 'uuid' },
      app: APP,
      deviceLabel: { type: 'string', maxLength: 100 },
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
      attemptCount: { type: 'number' },
      app: APP,
    },
  },
  {
    action: 'operator.login_throttled',
    entityType: 'operator',
    fields: { attemptCount: { type: 'number' }, waitSeconds: { type: 'number' }, app: APP },
  },
  {
    action: 'operator.login_throttle_user_band_tripped',
    entityType: 'operator',
    fields: { attemptCount: { type: 'number' }, app: APP },
  },
  { action: 'operator.login_unlocked', entityType: 'operator', fields: {} },
  {
    action: 'operator.password_changed',
    entityType: 'operator',
    fields: { credentialChanged: { type: 'boolean' }, mustChangePassword: { type: 'boolean' } },
  },
];
