import { describe, expect, it } from 'vitest';
import { can, PERMISSION_KEYS, type PermissionGrant } from './index.js';

const grants: PermissionGrant[] = [
  { permission: 'organization.view', allBranches: true },
  { permission: 'branches.manage', allBranches: false, branchIds: ['a'] },
  { permission: 'branches.view', allBranches: false, branchIds: [] },
  { permission: 'audit.view', allBranches: false },
];

describe('can', () => {
  it('allows an all-branches grant in every scope', () => {
    for (const scope of ['organization', 'any-branch', { branchId: 'z' }] as const) {
      expect(can(grants, 'organization.view', scope)).toBe(true);
    }
  });

  it('limits a branch grant to its branches', () => {
    expect(can(grants, 'branches.manage', { branchId: 'a' })).toBe(true);
    expect(can(grants, 'branches.manage', { branchId: 'b' })).toBe(false);
    expect(can(grants, 'branches.manage', 'any-branch')).toBe(true);
    expect(can(grants, 'branches.manage', 'organization')).toBe(false);
  });

  it('refuses what is not held, has no branch or has not loaded', () => {
    expect(can(grants, 'operators.view', 'any-branch')).toBe(false);
    expect(can(grants, 'branches.view', 'any-branch')).toBe(false);
    expect(can(grants, 'audit.view', 'any-branch')).toBe(false);
    expect(can(undefined, 'organization.view', 'any-branch')).toBe(false);
    expect(can([], 'organization.view', 'organization')).toBe(false);
  });

  it('takes only keys of the contract', () => {
    expect(PERMISSION_KEYS).toContain('operators.manage');
    // @ts-expect-error not a permission key
    expect(can(grants, 'operators.destroy', 'organization')).toBe(false);
  });
});
