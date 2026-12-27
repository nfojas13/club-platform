import type { AuditActionDefinition } from '../audit/index.js';

/** The allow-lists of the audited organization and branch actions (P1-19). */
const COUNT = { type: 'integer' } as const;
/** A name is at most 100 code points, which is at most 200 UTF-16 units. */
const NAME = { type: 'string', maxLength: 200 } as const;
const STATUS = { type: 'enum', values: ['active', 'archived'] } as const;

export const ORGANIZATION_AUDIT_ACTIONS: readonly AuditActionDefinition[] = [
  {
    action: 'organization.updated',
    entityType: 'organization',
    fields: {
      name: NAME,
      timeZone: { type: 'string', maxLength: 64 },
      defaultLocale: { type: 'string', maxLength: 16 },
      webIdleSignOutMinutes: COUNT,
    },
  },
  {
    action: 'branch.created',
    entityType: 'branch',
    fields: { code: { type: 'string', maxLength: 16 }, name: NAME, status: STATUS },
  },
  { action: 'branch.updated', entityType: 'branch', fields: { name: NAME } },
  {
    action: 'branch.archived',
    entityType: 'branch',
    fields: {
      status: STATUS,
      holderCount: COUNT,
      sessionsRevokedCount: COUNT,
      // Who was assigned to the branch and so lost that access, in groups (see the service).
      holderIds: { type: 'string', maxLength: 2000 },
    },
  },
];
