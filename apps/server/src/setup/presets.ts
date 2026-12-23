import { PERMISSION_KEYS, type PermissionKey } from '@club/contracts';
import { isOrganizationLevel } from '@club/domain';

/**
 * The suggested presets of 06 section 4 (Owner is a system set that already exists). None holds an
 * organization-level key, so each can be assigned for one branch (ADR 0017). Once seeded they are
 * ordinary, editable permission sets.
 */
export interface PermissionSetPreset {
  readonly slug: string;
  readonly name: string;
  readonly permissions: readonly PermissionKey[];
}

const branchKeys = PERMISSION_KEYS.filter((key) => !isOrganizationLevel(key));
const MANAGER_EXCLUDED = /^(payment_providers|backups|plugins)\./;

export const PERMISSION_SET_PRESETS: readonly PermissionSetPreset[] = [
  {
    slug: 'manager',
    name: 'Manager',
    permissions: branchKeys.filter((key) => !MANAGER_EXCLUDED.test(key)),
  },
  {
    slug: 'cashier',
    name: 'Cashier',
    permissions: [
      'hosts.view',
      'hosts.control',
      'sessions.manage',
      'customers.view',
      'customers.manage',
      'sales.create',
      'payments.view',
      'payments.take',
      'deposits.topup',
      'shifts.operate',
    ],
  },
  {
    slug: 'tournament_staff',
    name: 'Tournament staff',
    permissions: [
      'hosts.view',
      'tournaments.view',
      'tournaments.operate',
      'tournaments.resolve_disputes',
    ],
  },
  {
    slug: 'viewer',
    name: 'Viewer',
    permissions: branchKeys.filter((key) => key.endsWith('.view')),
  },
];
