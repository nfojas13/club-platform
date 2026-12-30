import type { AuditActionDefinition } from '../audit/index.js';

/** The allow-lists of the audited actions on host groups, stations and layouts (P2-07). */
/** A name is at most 100 code points, which is at most 200 UTF-16 units. */
const NAME = { type: 'string', maxLength: 200 } as const;
const LOCK_MODE = { type: 'enum', values: ['follow_image', 'lock_on', 'lock_off'] } as const;
const NUMBER = { type: 'integer' } as const;
const LAYOUT = { name: NAME, itemCount: NUMBER, itemsChanged: { type: 'boolean' } } as const;

export const PLACE_AUDIT_ACTIONS: readonly AuditActionDefinition[] = [
  { action: 'host_group.created', entityType: 'host_group', fields: { name: NAME } },
  { action: 'host_group.updated', entityType: 'host_group', fields: { name: NAME } },
  { action: 'host_group.deleted', entityType: 'host_group', fields: { name: NAME } },
  {
    action: 'station.updated',
    entityType: 'station',
    fields: {
      number: NUMBER,
      name: NAME,
      hostGroupId: { type: 'uuid' },
      lockMode: LOCK_MODE,
      trialReleaseMinutes: NUMBER,
    },
  },
  {
    action: 'station.retired',
    entityType: 'station',
    fields: {
      number: NUMBER,
      name: NAME,
      hostGroupId: { type: 'uuid' },
      retired: { type: 'boolean' },
      layoutsChangedCount: NUMBER,
    },
  },
  { action: 'layout.created', entityType: 'layout', fields: LAYOUT },
  { action: 'layout.updated', entityType: 'layout', fields: LAYOUT },
  { action: 'layout.deleted', entityType: 'layout', fields: LAYOUT },
];
