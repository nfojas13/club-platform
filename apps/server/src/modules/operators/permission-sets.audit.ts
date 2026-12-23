import type { AuditActionDefinition } from '../audit/index.js';

/**
 * The allow-lists of the audited permission-set actions (P1-18). One change can need several rows,
 * so that a list of keys is never cut to the length of a field: every row of one change carries the
 * same `changeId`, and `part` of `partCount`. The name, the counts and the flags are on part 1.
 */
const COUNT = { type: 'integer' } as const;
/** A name is at most 100 code points, which is at most 200 UTF-16 units. */
const NAME = { type: 'string', maxLength: 200 } as const;
const KEYS = { type: 'string', maxLength: 2000 } as const;
const FIELDS = {
  changeId: { type: 'uuid' },
  part: COUNT,
  partCount: COUNT,
  name: NAME,
  added: KEYS,
  removed: KEYS,
  addedCount: COUNT,
  removedCount: COUNT,
  holderCount: COUNT,
  sessionsRevokedCount: COUNT,
} as const;

export const PERMISSION_SET_AUDIT_ACTIONS: readonly AuditActionDefinition[] = [
  { action: 'permission_set.created', entityType: 'permission_set', fields: FIELDS },
  { action: 'permission_set.updated', entityType: 'permission_set', fields: FIELDS },
  { action: 'permission_set.deleted', entityType: 'permission_set', fields: FIELDS },
];
