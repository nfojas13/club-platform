import { describe, expect, it } from 'vitest';
import {
  assignmentKey,
  canGrant,
  covers,
  diffAssignments,
  effectiveGrants,
  firstUncovered,
  holdsEverywhere,
  holdsIn,
  isOrganizationLevel,
} from './operator-access.js';

const B1 = 'branch-1';
const B2 = 'branch-2';
const grant = (permissions: string[], branchId: string | null = null) => ({
  permissions,
  branchId,
});

describe('effectiveGrants', () => {
  it('merges sets and keeps all-branches apart from branch lists', () => {
    const held = effectiveGrants([
      grant(['a.view', 'b.view'], B1),
      grant(['a.view'], B2),
      grant(['c.view']),
    ]);
    expect(held.get('a.view')).toEqual({ all: false, branches: new Set([B1, B2]) });
    expect(held.get('c.view')).toEqual({ all: true, branches: new Set() });
    expect(held.has('d.view')).toBe(false);
  });
});

describe('holds', () => {
  const held = effectiveGrants([grant(['a.view'], B1), grant(['c.view'])]);
  it('holdsEverywhere needs an all-branches assignment', () => {
    expect(holdsEverywhere(held, 'c.view')).toBe(true);
    expect(holdsEverywhere(held, 'a.view')).toBe(false);
    expect(holdsEverywhere(held, 'zzz.view')).toBe(false);
  });
  it('holdsIn accepts a branch assignment or an all-branches one', () => {
    expect(holdsIn(held, 'a.view', B1)).toBe(true);
    expect(holdsIn(held, 'a.view', B2)).toBe(false);
    expect(holdsIn(held, 'c.view', B2)).toBe(true);
    expect(holdsIn(held, 'zzz.view', B1)).toBe(false);
  });
});

describe('covers (the target rule)', () => {
  it('an all-branches holding covers anything of that permission', () => {
    const caller = effectiveGrants([grant(['a.view'])]);
    expect(covers(caller, effectiveGrants([grant(['a.view'], B1)]))).toBe(true);
    expect(covers(caller, effectiveGrants([grant(['a.view'])]))).toBe(true);
  });

  it('a branch holding does not cover all branches or another branch', () => {
    const caller = effectiveGrants([grant(['a.view'], B1)]);
    expect(firstUncovered(caller, effectiveGrants([grant(['a.view'])]))).toBe('a.view');
    expect(firstUncovered(caller, effectiveGrants([grant(['a.view'], B2)]))).toBe('a.view');
    expect(firstUncovered(caller, effectiveGrants([grant(['a.view'], B1)]))).toBeUndefined();
  });

  it('a permission the caller lacks is never covered, and an empty target is always covered', () => {
    const caller = effectiveGrants([grant(['a.view'])]);
    expect(firstUncovered(caller, effectiveGrants([grant(['b.view'], B1)]))).toBe('b.view');
    expect(covers(caller, effectiveGrants([]))).toBe(true);
  });

  it('every branch of the target must be covered, not just one', () => {
    const caller = effectiveGrants([grant(['a.view'], B1)]);
    const target = effectiveGrants([grant(['a.view'], B1), grant(['a.view'], B2)]);
    expect(covers(caller, target)).toBe(false);
  });
});

describe('canGrant', () => {
  it('needs every permission of the set in that branch', () => {
    const caller = effectiveGrants([grant(['a.view', 'b.view'], B1), grant(['a.view'])]);
    expect(canGrant(caller, ['a.view'], B2)).toBe(true);
    expect(canGrant(caller, ['a.view', 'b.view'], B1)).toBe(true);
    expect(canGrant(caller, ['a.view', 'b.view'], B2)).toBe(false);
    expect(canGrant(caller, ['a.view'], null)).toBe(true);
    expect(canGrant(caller, ['b.view'], null)).toBe(false);
  });
});

describe('isOrganizationLevel', () => {
  it.each([
    ['operators.manage', true],
    ['operators.view', true],
    ['permission_sets.manage', true],
    ['organization.view', true],
    ['hosts.view', false],
    ['branches.manage', false],
  ])('%s -> %s', (key, expected) => {
    expect(isOrganizationLevel(key)).toBe(expected);
  });
});

describe('diffAssignments', () => {
  it('splits added, removed and kept by set and branch', () => {
    const current = [
      { id: '1', permissionSetId: 's1', branchId: null },
      { id: '2', permissionSetId: 's2', branchId: B1 },
    ];
    const wanted = [
      { permissionSetId: 's2', branchId: B1 },
      { permissionSetId: 's2', branchId: B2 },
    ];
    const diff = diffAssignments(current, wanted);
    expect(diff.added).toEqual([{ permissionSetId: 's2', branchId: B2 }]);
    expect(diff.removed.map((r) => r.id)).toEqual(['1']);
    expect(diff.kept.map((r) => r.id)).toEqual(['2']);
    expect(assignmentKey('s1', null)).toBe('s1@all');
  });
});
