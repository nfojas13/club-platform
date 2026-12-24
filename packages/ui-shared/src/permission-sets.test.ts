import { describe, expect, it } from 'vitest';
import {
  applyPermissionChanges,
  NO_CHANGES,
  permissionLock,
  permissionSetNameSchema,
  permissionSetUsers,
  togglePermission,
} from './permission-sets.js';
import { validateForm } from './auth-schemas.js';

describe('permission changes', () => {
  it('keeps the intent over a list that someone else changed', () => {
    const changes = togglePermission(
      togglePermission(NO_CHANGES, ['a.a', 'b.b'], 'c.c', true),
      ['a.a', 'b.b'],
      'b.b',
      false,
    );
    // Meanwhile a.a was removed and d.d added.
    expect(applyPermissionChanges(['b.b', 'd.d'], changes)).toEqual({
      keys: ['d.d', 'c.c'],
      added: ['c.c'],
      removed: ['b.b'],
    });
  });

  it('has no net change when ticked and unticked again, or when the server caught up', () => {
    const ticked = togglePermission(NO_CHANGES, [], 'a.a', true);
    expect(togglePermission(ticked, [], 'a.a', false)).toEqual(NO_CHANGES);
    expect(applyPermissionChanges(['a.a'], ticked)).toMatchObject({ added: [], removed: [] });
  });

  it('says why a permission cannot be added', () => {
    const grants = [
      { permission: 'operators.view', allBranches: true },
      { permission: 'hosts.view', allBranches: false, branchIds: ['x'] },
    ];
    expect(permissionLock(grants, 'hosts.view', false)).toBe('not_held');
    expect(permissionLock(grants, 'operators.view', false)).toBeUndefined();
    expect(permissionLock(grants, 'operators.view', true)).toBe('single_branch_use');
  });

  it('collects the users of a set', () => {
    const operators = [
      { assignments: [{ permissionSetId: 's', branchId: 'x' }, { permissionSetId: 's' }] },
      { assignments: [{ permissionSetId: 'other' }] },
    ];
    expect(permissionSetUsers(operators, 's')).toEqual([
      { operator: operators[0], branchIds: ['x', undefined] },
    ]);
  });

  it('checks the name', () => {
    expect(validateForm(permissionSetNameSchema, { name: '  Cashier ' })).toMatchObject({
      ok: true,
      data: { name: 'Cashier' },
    });
    expect(validateForm(permissionSetNameSchema, { name: ' ' })).toMatchObject({
      errors: { name: 'required' },
    });
  });
});
