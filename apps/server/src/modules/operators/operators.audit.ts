import type { AuditActionDefinition } from '../audit/index.js';

/**
 * The allow-lists of the audited actions of the operators API (ADR 0017: `changes` come from a
 * per-action list, never from a request body). Names follow ADR 0018: nothing that names a secret;
 * `credentialChanged` says that a password was set, and the value is never recorded. They are
 * registered with the audit service when `OperatorsModule` starts.
 */
const STATUS = { type: 'enum', values: ['active', 'disabled'] } as const;
const COUNT = { type: 'integer' } as const;
/** A name is at most 100 code points, which is at most 200 UTF-16 units. */
const NAME = { type: 'string', maxLength: 200 } as const;

export const OPERATOR_AUDIT_ACTIONS: readonly AuditActionDefinition[] = [
  {
    action: 'operator.created',
    entityType: 'operator',
    fields: {
      username: { type: 'string', maxLength: 64 },
      displayName: NAME,
      status: STATUS,
      mustChangeBy: { type: 'timestamp' },
    },
  },
  {
    action: 'operator.updated',
    entityType: 'operator',
    fields: { displayName: NAME },
  },
  {
    action: 'operator.password_reset',
    entityType: 'operator',
    fields: {
      credentialChanged: { type: 'boolean' },
      mustChangeBy: { type: 'timestamp' },
      sessionsRevokedCount: COUNT,
    },
  },
  {
    action: 'operator.disabled',
    entityType: 'operator',
    fields: { status: STATUS, sessionsRevokedCount: COUNT },
  },
  { action: 'operator.enabled', entityType: 'operator', fields: { status: STATUS } },
  // `operator_session.revoked_all` (DELETE /operators/{id}/sessions) is registered by the sessions wiring (P1-15).
  {
    action: 'operator.assignments_replaced',
    entityType: 'operator',
    fields: {
      addedCount: COUNT,
      removedCount: COUNT,
      added: { type: 'string', maxLength: 2000 },
      removed: { type: 'string', maxLength: 2000 },
      sessionsRevokedCount: COUNT,
    },
  },
];
