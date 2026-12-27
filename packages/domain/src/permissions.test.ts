import { describe, expect, it } from 'vitest';
import {
  branchesWithPermission,
  buildGrants,
  canEditPermissionSet,
  canManageOperator,
  canGrantSet,
  covers,
  hasPermission,
  holdsPermissionAnywhere,
} from './permissions.js';

const catalogue = new Set(['a.view', 'a.manage', 'b.view']);
const B1 = '00000000-0000-7000-8000-000000000001';
const B2 = '00000000-0000-7000-8000-000000000002';

describe('permission evaluation', () => {
  it('an all-branches assignment holds for every branch and for organization scope', () => {
    const g = buildGrants(catalogue, [{ branchId: null, systemKey: null, keys: ['a.view'] }]);
    expect(hasPermission(g, 'a.view', null)).toBe(true);
    expect(hasPermission(g, 'a.view', B1)).toBe(true);
    expect(hasPermission(g, 'a.manage', B1)).toBe(false);
    expect(branchesWithPermission(g, 'a.view')).toEqual({ all: true });
  });

  it('a branch assignment holds for that branch only, never for organization scope', () => {
    const g = buildGrants(catalogue, [{ branchId: B1, systemKey: null, keys: ['a.view'] }]);
    expect(hasPermission(g, 'a.view', B1)).toBe(true);
    expect(hasPermission(g, 'a.view', B2)).toBe(false);
    expect(hasPermission(g, 'a.view', null)).toBe(false);
    expect(holdsPermissionAnywhere(g, 'a.view')).toBe(true);
    expect(holdsPermissionAnywhere(g, 'a.manage')).toBe(false);
    expect(branchesWithPermission(g, 'a.view')).toEqual({ all: false, branchIds: [B1] });
    expect(branchesWithPermission(g, 'a.manage')).toEqual({ all: false, branchIds: [] });
  });

  it('keys of several assignments add up', () => {
    const g = buildGrants(catalogue, [
      { branchId: B1, systemKey: null, keys: ['a.view'] },
      { branchId: B1, systemKey: null, keys: ['a.manage'] },
      { branchId: B2, systemKey: null, keys: ['a.view'] },
    ]);
    expect(hasPermission(g, 'a.manage', B1)).toBe(true);
    expect(hasPermission(g, 'a.manage', B2)).toBe(false);
  });

  it('the Owner set is the whole catalogue, including keys added later', () => {
    const g = buildGrants(catalogue, [{ branchId: null, systemKey: 'owner', keys: [] }]);
    for (const key of catalogue) expect(hasPermission(g, key, B1)).toBe(true);
    expect(hasPermission(g, 'z.unknown', B1)).toBe(false);
  });

  it('an Owner assignment bound to a branch grants nothing', () => {
    const g = buildGrants(catalogue, [{ branchId: B1, systemKey: 'owner', keys: [] }]);
    expect(holdsPermissionAnywhere(g, 'a.view')).toBe(false);
  });

  it('keys outside the catalogue are never granted', () => {
    const g = buildGrants(catalogue, [{ branchId: null, systemKey: null, keys: ['z.unknown'] }]);
    expect(hasPermission(g, 'z.unknown', null)).toBe(false);
    expect(holdsPermissionAnywhere(g, 'z.unknown')).toBe(false);
  });

  it('no assignments grant nothing', () => {
    const g = buildGrants(catalogue, []);
    expect(hasPermission(g, 'a.view', B1)).toBe(false);
    expect(branchesWithPermission(g, 'a.view')).toEqual({ all: false, branchIds: [] });
  });
});

describe('isOwner', () => {
  it('is true only for an all-branches Owner assignment', () => {
    expect(buildGrants(catalogue, [{ branchId: null, systemKey: 'owner', keys: [] }]).isOwner).toBe(
      true,
    );
    expect(buildGrants(catalogue, [{ branchId: B1, systemKey: 'owner', keys: [] }]).isOwner).toBe(
      false,
    );
    expect(
      buildGrants(catalogue, [{ branchId: null, systemKey: null, keys: ['a.view'] }]).isOwner,
    ).toBe(false);
  });
});

const grants = (...rows: { branchId?: string; keys?: string[]; owner?: boolean }[]) =>
  buildGrants(
    catalogue,
    rows.map((r) => ({
      branchId: r.branchId ?? null,
      systemKey: r.owner ? 'owner' : null,
      keys: r.keys ?? [],
    })),
  );

describe('covers (target-subset rule)', () => {
  it('an all-branches target key needs an all-branches caller key', () => {
    const target = grants({ keys: ['a.view'] });
    expect(covers(grants({ keys: ['a.view'] }), target)).toBe(true);
    expect(covers(grants({ branchId: B1, keys: ['a.view'] }), target)).toBe(false);
  });

  it('a branch target key needs a caller key for that branch or for all branches', () => {
    const target = grants({ branchId: B1, keys: ['a.view'] });
    expect(covers(grants({ branchId: B1, keys: ['a.view'] }), target)).toBe(true);
    expect(covers(grants({ keys: ['a.view'] }), target)).toBe(true);
    expect(covers(grants({ branchId: B2, keys: ['a.view'] }), target)).toBe(false);
    expect(covers(grants({ branchId: B1, keys: ['b.view'] }), target)).toBe(false);
  });

  it('only an owner covers an owner', () => {
    const target = grants({ owner: true });
    expect(covers(grants({ keys: [...catalogue] }), target)).toBe(false); // every key is not the Owner set
    expect(covers(grants({ keys: ['a.view', 'a.manage'] }), target)).toBe(false);
    expect(covers(grants({ owner: true }), target)).toBe(true);
  });

  it('an empty target is covered by anyone, and unknown keys in the target are not part of it', () => {
    expect(covers(grants(), grants())).toBe(true);
    expect(covers(grants(), grants({ keys: ['z.unknown'] }))).toBe(true);
  });
});

describe('canGrantSet (grant escalation)', () => {
  const set = { systemKey: null, keys: ['a.view', 'a.manage'] };
  it('needs every key at the scope', () => {
    expect(canGrantSet(grants({ keys: ['a.view', 'a.manage'] }), set, null)).toBe(true);
    expect(canGrantSet(grants({ keys: ['a.view', 'a.manage'] }), set, B1)).toBe(true);
    expect(canGrantSet(grants({ keys: ['a.view'] }), set, B1)).toBe(false);
  });
  it('a branch-only caller grants for that branch only, never all branches', () => {
    const caller = grants({ branchId: B1, keys: ['a.view', 'a.manage'] });
    expect(canGrantSet(caller, set, B1)).toBe(true);
    expect(canGrantSet(caller, set, B2)).toBe(false);
    expect(canGrantSet(caller, set, null)).toBe(false);
  });
  it('an empty set can be granted, an unknown key cannot', () => {
    expect(canGrantSet(grants(), { systemKey: null, keys: [] }, null)).toBe(true);
    expect(
      canGrantSet(grants({ owner: true }), { systemKey: null, keys: ['z.unknown'] }, null),
    ).toBe(false);
  });
  it('the Owner set is given by an owner, for all branches only', () => {
    const owner = { systemKey: 'owner', keys: [] };
    expect(canGrantSet(grants({ owner: true }), owner, null)).toBe(true);
    expect(canGrantSet(grants({ owner: true }), owner, B1)).toBe(false);
    expect(canGrantSet(grants({ keys: [...catalogue] }), owner, null)).toBe(false);
  });
});

describe('Owner target and operator management', () => {
  const allKeys = grants({ keys: [...catalogue] });
  it('holding every key does not cover an Owner', () => {
    expect(covers(allKeys, grants({ owner: true }))).toBe(false);
    expect(covers(grants({ owner: true }), grants({ owner: true }))).toBe(true);
  });
  it('only an Owner manages an Owner', () => {
    const owner = grants({ owner: true });
    expect(canManageOperator(allKeys, owner, { callerId: 'caller', targetId: 'target' })).toBe(
      false,
    );
    expect(canManageOperator(owner, owner, { callerId: 'caller', targetId: 'target' })).toBe(true);
  });
  it('nobody manages themselves, not even an Owner', () => {
    expect(
      canManageOperator(grants({ owner: true }), grants({ owner: true }), {
        callerId: 'same',
        targetId: 'SAME',
      }),
    ).toBe(false);
    expect(
      canManageOperator(allKeys, grants({ keys: ['a.view'] }), {
        callerId: 'same',
        targetId: 'SAME',
      }),
    ).toBe(false);
  });
  it('the subset rule applies, including a target grant in a branch the caller lacks (archived)', () => {
    const caller = grants({ branchId: B1, keys: ['a.view'] });
    expect(
      canManageOperator(caller, grants({ branchId: B1, keys: ['a.view'] }), {
        callerId: 'caller',
        targetId: 'target',
      }),
    ).toBe(true);
    expect(
      canManageOperator(
        caller,
        grants({ branchId: B1, keys: ['a.view'] }, { branchId: B2, keys: ['a.view'] }),
        { callerId: 'caller', targetId: 'target' },
      ),
    ).toBe(false);
    expect(
      canManageOperator(caller, grants({ keys: ['a.view'] }), {
        callerId: 'caller',
        targetId: 'target',
      }),
    ).toBe(false);
    expect(canManageOperator(caller, grants(), { callerId: 'caller', targetId: 'target' })).toBe(
      true,
    );
  });
});

describe('canEditPermissionSet', () => {
  const used = (assignedScopes: (string | null)[], ...assignees: ReturnType<typeof grants>[]) => ({
    unused: false as const,
    assignedScopes,
    assignees,
  });
  const add = (...addedKeys: string[]) => ({ addedKeys, removedKeys: [] as string[] });

  it('needs the added keys at every place the set is assigned', () => {
    const caller = grants({ branchId: B1, keys: ['a.view'] });
    const who = grants({ branchId: B1, keys: ['b.view'] });
    expect(canEditPermissionSet(caller, add('a.view'), used([B1], who))).toBe(true);
    expect(canEditPermissionSet(caller, add('a.view'), used([B1, B2], who))).toBe(false);
    expect(canEditPermissionSet(caller, add('a.view'), used([null], who))).toBe(false);
    expect(
      canEditPermissionSet(grants({ keys: ['a.view'] }), add('a.view'), used([B1, B2, null], who)),
    ).toBe(true);
  });
  it('a removal needs the caller to cover every assignee', () => {
    const caller = grants({ branchId: B1, keys: ['a.view', 'b.view'] });
    const remove = { addedKeys: [], removedKeys: ['a.view'] };
    expect(
      canEditPermissionSet(caller, remove, used([B1], grants({ branchId: B1, keys: ['a.view'] }))),
    ).toBe(true);
    expect(canEditPermissionSet(caller, remove, used([B1], grants({ owner: true })))).toBe(false);
    expect(
      canEditPermissionSet(caller, remove, used([B1], grants({ branchId: B2, keys: ['a.view'] }))),
    ).toBe(false);
  });
  it('an unused set may be edited; a set in use with no scope or no assignee reads as a failure', () => {
    expect(canEditPermissionSet(grants(), add('a.view'), { unused: true })).toBe(true);
    expect(canEditPermissionSet(grants({ owner: true }), add('a.view'), used([], grants()))).toBe(
      false,
    );
    expect(canEditPermissionSet(grants({ owner: true }), add(), used([B1]))).toBe(false);
  });
  it('an edit that adds and removes nothing still needs a readable usage', () => {
    expect(canEditPermissionSet(grants(), add(), used([B1], grants({ keys: ['a.view'] })))).toBe(
      true,
    );
  });
});

describe('owner-only keys (ADR 0021)', () => {
  const exempt = 'operators.idle_signout_exempt';
  const keys = new Set([...catalogue, exempt]);
  const of = (...rows: { branchId?: string; keys?: string[]; owner?: boolean }[]) =>
    buildGrants(
      keys,
      rows.map((r) => ({
        branchId: r.branchId ?? null,
        systemKey: r.owner ? 'owner' : null,
        keys: r.keys ?? [],
      })),
    );
  const owner = of({ owner: true });
  const holder = of({ keys: [...keys] });
  const set = { systemKey: null, keys: [exempt] };

  it('the Owner set does not include them; another set gives them to an Owner', () => {
    expect(owner.orgWide.has(exempt)).toBe(false);
    expect([...owner.orgWide].sort()).toEqual([...catalogue].sort());
    expect(of({ owner: true }, { keys: [exempt] }).orgWide.has(exempt)).toBe(true);
  });

  it('only an Owner gives them, for all branches, without holding them', () => {
    expect(canGrantSet(owner, set, null)).toBe(true);
    expect(canGrantSet(owner, set, B1)).toBe(false);
    expect(canGrantSet(holder, set, null)).toBe(false);
    expect(canGrantSet(owner, { systemKey: null, keys: [exempt, 'z.unknown'] }, null)).toBe(false);
  });

  it('only an Owner covers an account that holds one', () => {
    const target = of({ keys: [exempt, 'a.view'] });
    expect(covers(owner, target)).toBe(true);
    expect(covers(holder, target)).toBe(false);
    const ids = { callerId: B1, targetId: B2 };
    expect(canManageOperator(holder, target, ids)).toBe(false);
    expect(canManageOperator(owner, target, ids)).toBe(true);
  });

  it('a set edit adds them for an Owner only, and lowers an exempt holder for an Owner only', () => {
    const assignees = [of({ keys: [exempt, 'a.view'] })];
    const usage = { unused: false as const, assignedScopes: [null], assignees };
    const add = { addedKeys: [exempt], removedKeys: [] };
    const remove = { addedKeys: [], removedKeys: ['a.view'] };
    expect(canEditPermissionSet(owner, add, usage)).toBe(true);
    expect(canEditPermissionSet(holder, add, usage)).toBe(false);
    expect(canEditPermissionSet(owner, remove, usage)).toBe(true);
    expect(canEditPermissionSet(holder, remove, usage)).toBe(false);
  });
});
