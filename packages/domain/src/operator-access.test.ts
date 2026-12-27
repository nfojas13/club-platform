import { describe, expect, it } from 'vitest';
import {
  assignmentKey,
  diffAssignments,
  isOrganizationLevel,
  operatorCallerAccess,
  permissionSetCallerAccess,
} from './operator-access.js';
import { buildGrants, canGrantSet, covers, hasPermission } from './permissions.js';

// The first block holds the assertions of the tests that P1-17 wrote for its own copy of the
// holding, covering and granting rules (effectiveGrants, holdsEverywhere, holdsIn, firstUncovered,
// covers, canGrant). That copy was removed when P1-16 merged; the same cases now run against
// buildGrants / hasPermission / covers / canGrantSet of permissions.ts.
const B1 = 'branch-1';
const B2 = 'branch-2';
const CATALOGUE = new Set(['a.view', 'b.view', 'c.view', 'd.view', 'zzz.view']);
const grant = (keys: string[], branchId: string | null = null) => ({
  keys,
  branchId,
  systemKey: null,
});
const grantsOf = (...rows: ReturnType<typeof grant>[]) => buildGrants(CATALOGUE, rows);

describe('buildGrants (was effectiveGrants)', () => {
  it('merges sets and keeps all-branches apart from branch lists', () => {
    const held = grantsOf(
      grant(['a.view', 'b.view'], B1),
      grant(['a.view'], B2),
      grant(['c.view']),
    );
    expect(held.byBranch.get(B1)).toEqual(new Set(['a.view', 'b.view']));
    expect(held.byBranch.get(B2)).toEqual(new Set(['a.view']));
    expect(held.orgWide).toEqual(new Set(['c.view']));
    expect(held.orgWide.has('d.view')).toBe(false);
  });
});

describe('hasPermission (was holdsEverywhere and holdsIn)', () => {
  const held = grantsOf(grant(['a.view'], B1), grant(['c.view']));
  it('null needs an all-branches assignment', () => {
    expect(hasPermission(held, 'c.view', null)).toBe(true);
    expect(hasPermission(held, 'a.view', null)).toBe(false);
    expect(hasPermission(held, 'zzz.view', null)).toBe(false);
  });
  it('a branch accepts a branch assignment or an all-branches one', () => {
    expect(hasPermission(held, 'a.view', B1)).toBe(true);
    expect(hasPermission(held, 'a.view', B2)).toBe(false);
    expect(hasPermission(held, 'c.view', B2)).toBe(true);
    expect(hasPermission(held, 'zzz.view', B1)).toBe(false);
  });
});

describe('covers (the target rule)', () => {
  it('an all-branches holding covers anything of that permission', () => {
    const caller = grantsOf(grant(['a.view']));
    expect(covers(caller, grantsOf(grant(['a.view'], B1)))).toBe(true);
    expect(covers(caller, grantsOf(grant(['a.view'])))).toBe(true);
  });

  it('a branch holding does not cover all branches or another branch', () => {
    const caller = grantsOf(grant(['a.view'], B1));
    expect(covers(caller, grantsOf(grant(['a.view'])))).toBe(false);
    expect(covers(caller, grantsOf(grant(['a.view'], B2)))).toBe(false);
    expect(covers(caller, grantsOf(grant(['a.view'], B1)))).toBe(true);
  });

  it('a permission the caller lacks is never covered, and an empty target is always covered', () => {
    const caller = grantsOf(grant(['a.view']));
    expect(covers(caller, grantsOf(grant(['b.view'], B1)))).toBe(false);
    expect(covers(caller, grantsOf())).toBe(true);
  });

  it('every branch of the target must be covered, not just one', () => {
    const caller = grantsOf(grant(['a.view'], B1));
    expect(covers(caller, grantsOf(grant(['a.view'], B1), grant(['a.view'], B2)))).toBe(false);
  });
});

describe('canGrantSet (was canGrant)', () => {
  it('needs every permission of the set in that branch', () => {
    const caller = grantsOf(grant(['a.view', 'b.view'], B1), grant(['a.view']));
    const set = (keys: string[]) => ({ systemKey: null, keys });
    expect(canGrantSet(caller, set(['a.view']), B2)).toBe(true);
    expect(canGrantSet(caller, set(['a.view', 'b.view']), B1)).toBe(true);
    expect(canGrantSet(caller, set(['a.view', 'b.view']), B2)).toBe(false);
    expect(canGrantSet(caller, set(['a.view']), null)).toBe(true);
    expect(canGrantSet(caller, set(['b.view']), null)).toBe(false);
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

describe('caller access hints (ADR 0020)', () => {
  const keys = new Set(['operators.manage', 'hosts.view', 'organization.view']);
  const of = (...rows: ReturnType<typeof grant>[]) => buildGrants(keys, rows);
  const owner = buildGrants(keys, [{ keys: [], branchId: null, systemKey: 'owner' }]);
  const manager = of(grant(['operators.manage']), grant(['hosts.view'], B1));
  const ids = { callerId: 'a', targetId: 'b' };
  const self = { callerId: 'a', targetId: 'A' };
  const none = {
    rename: false,
    reset: false,
    changeStatus: false,
    replaceAssignments: false,
    revokeSessions: false,
    unlockLogin: false,
  };

  it('is all false without operators.manage for all branches, even on the own account', () => {
    for (const caller of [undefined, of(grant(['operators.manage'], B1))]) {
      expect(operatorCallerAccess(caller, of(), ids)).toEqual(none);
      expect(operatorCallerAccess(caller, of(), self)).toEqual(none);
    }
  });

  it('allows everything but unlocking on a covered operator, nothing on one not covered', () => {
    expect(operatorCallerAccess(manager, of(grant(['hosts.view'], B1)), ids)).toEqual({
      rename: true,
      reset: true,
      changeStatus: true,
      replaceAssignments: true,
      revokeSessions: true,
      unlockLogin: false,
    });
    expect(operatorCallerAccess(manager, of(grant(['hosts.view'], B2)), ids)).toEqual(none);
    expect(operatorCallerAccess(manager, owner, ids)).toEqual(none);
  });

  it('allows only rename and ending sessions on the own account', () => {
    expect(operatorCallerAccess(owner, owner, self)).toEqual({
      ...none,
      rename: true,
      revokeSessions: true,
    });
    expect(operatorCallerAccess(owner, owner, ids).unlockLogin).toBe(true);
  });

  it('lists the branches a set can be given in', () => {
    const set = { systemKey: null, keys: ['hosts.view'] };
    expect(permissionSetCallerAccess(manager, set, [B1, B2])).toEqual({
      grantAllBranches: false,
      grantBranchIds: [B1],
    });
    const orgSet = { systemKey: null, keys: ['operators.manage'] };
    expect(permissionSetCallerAccess(manager, orgSet, [B1])).toEqual({
      grantAllBranches: true,
      grantBranchIds: [],
    });
    const ownerSet = { systemKey: 'owner', keys: [] };
    expect(permissionSetCallerAccess(owner, ownerSet, [B1])).toEqual({
      grantAllBranches: true,
      grantBranchIds: [],
    });
    expect(permissionSetCallerAccess(manager, ownerSet, [B1]).grantAllBranches).toBe(false);
    expect(permissionSetCallerAccess(undefined, set, [B1])).toEqual({
      grantAllBranches: false,
      grantBranchIds: [],
    });
  });
});
