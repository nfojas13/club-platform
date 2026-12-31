import type { AuditActionDefinition } from '../audit/index.js';

/**
 * The allow-lists of the audited member actions (P2-09). `actorBranchIds`: the branches in which the
 * operator holds `customers.manage`, empty for all branches (ADR 0027). A password is never
 * recorded, only that one was set.
 */
/** A name is at most 100 code points, which is at most 200 UTF-16 units. */
const NAME = { type: 'string', maxLength: 200 } as const;
const STATUS = { type: 'enum', values: ['active', 'disabled'] } as const;
const ACTOR_BRANCHES = { type: 'uuids' } as const;

export const MEMBER_AUDIT_ACTIONS: readonly AuditActionDefinition[] = [
  {
    action: 'customer.created',
    entityType: 'customer',
    fields: {
      username: { type: 'string', maxLength: 64 },
      displayName: NAME,
      status: STATUS,
      consentAt: { type: 'timestamp' },
      actorBranchIds: ACTOR_BRANCHES,
    },
  },
  {
    action: 'customer.updated',
    entityType: 'customer',
    fields: { displayName: NAME, actorBranchIds: ACTOR_BRANCHES },
  },
  {
    action: 'customer.password_reset',
    entityType: 'customer',
    fields: {
      credentialChanged: { type: 'boolean' },
      endedSessionsCount: { type: 'integer' },
      endedSessionId: { type: 'uuid' },
      actorBranchIds: ACTOR_BRANCHES,
    },
  },
  {
    action: 'customer.disabled',
    entityType: 'customer',
    fields: {
      status: STATUS,
      endedSessionsCount: { type: 'integer' },
      endedSessionId: { type: 'uuid' },
      actorBranchIds: ACTOR_BRANCHES,
    },
  },
  // The member's own change at a PC (P2-11): the actor is the PC.
  {
    action: 'customer.password_changed',
    entityType: 'customer',
    fields: {
      credentialChanged: { type: 'boolean' },
      mustChangePassword: { type: 'boolean' },
    },
  },
  {
    action: 'customer.enabled',
    entityType: 'customer',
    fields: { status: STATUS, actorBranchIds: ACTOR_BRANCHES },
  },
];
