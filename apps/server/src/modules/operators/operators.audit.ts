import type { AuditActionDefinition } from './operators.tokens.js';

/**
 * The allow-lists of the audited actions of the operators API (ADR 0017: `changes` come from a
 * per-action list, never from a request body). Names follow ADR 0018: nothing that names a secret;
 * `credentialChanged` says that a password was set, and the value is never recorded.
 */
const STATUS = { type: 'enum', values: ['active', 'disabled'] } as const;
const COUNT = { type: 'number' } as const;

export const OPERATOR_AUDIT_ACTIONS: readonly AuditActionDefinition[] = [
  {
    action: 'operator.created',
    entityType: 'operator',
    fields: {
      username: { type: 'string', maxLength: 64 },
      displayName: { type: 'string', maxLength: 100 },
      status: STATUS,
      mustChangeBy: { type: 'timestamp' },
    },
  },
  {
    action: 'operator.updated',
    entityType: 'operator',
    fields: { displayName: { type: 'string', maxLength: 100 } },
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
  {
    action: 'operator_session.revoked_all',
    entityType: 'operator',
    fields: { sessionsRevokedCount: COUNT },
  },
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
