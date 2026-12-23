import { describe, expect, it } from 'vitest';
import type { ProfileData } from '../../db/auth-repository.js';
import { buildProfile, holdsPermission } from './profile.js';

const org = { name: 'Pixel Arena', currency: 'PHP', timeZone: 'Asia/Manila', defaultLocale: 'en' };
const branch = (id: string, status = 'active') => ({
  id,
  code: id.toUpperCase(),
  name: id,
  status,
  version: 1,
});
const operator = { id: 'o', username: 'maria', displayName: 'Maria', mustChangePassword: false };
const catalogue = ['a.view', 'b.edit', 'mobile.use'];

const data = (over: Partial<ProfileData>): ProfileData => ({
  organization: org,
  assignments: [],
  items: [],
  branches: [branch('qc'), branch('mk'), branch('old', 'archived')],
  ...over,
});

describe('buildProfile', () => {
  it('gives an operator without assignments nothing', () => {
    const p = buildProfile(operator, 's', data({}), catalogue);
    expect(p.permissions).toEqual([]);
    expect(p.branches).toEqual([]);
    expect(p.sessionId).toBe('s');
  });

  it('computes the Owner set from the catalogue and lists every branch', () => {
    const p = buildProfile(
      operator,
      's',
      data({ assignments: [{ setId: 'owner', isOwnerSet: true, branchId: null }] }),
      catalogue,
    );
    expect(p.permissions).toEqual(
      catalogue.map((permission) => ({ permission, allBranches: true })),
    );
    expect(p.branches.map((b) => b.id)).toEqual(['qc', 'mk', 'old']);
  });

  it('merges a branch permission, and lets all-branches win over a list', () => {
    const p = buildProfile(
      operator,
      's',
      data({
        assignments: [
          { setId: 'x', isOwnerSet: false, branchId: 'qc' },
          { setId: 'y', isOwnerSet: false, branchId: 'mk' },
          { setId: 'z', isOwnerSet: false, branchId: null },
        ],
        items: [
          { setId: 'x', key: 'a.view' },
          { setId: 'y', key: 'a.view' },
          { setId: 'y', key: 'b.edit' },
          { setId: 'z', key: 'a.view' },
        ],
      }),
      catalogue,
    );
    expect(p.permissions).toEqual([
      { permission: 'a.view', allBranches: true },
      { permission: 'b.edit', allBranches: false, branchIds: ['mk'] },
    ]);
  });

  it('lists an archived branch but grants nothing in it', () => {
    const p = buildProfile(
      operator,
      's',
      data({
        assignments: [{ setId: 'x', isOwnerSet: false, branchId: 'old' }],
        items: [{ setId: 'x', key: 'a.view' }],
      }),
      catalogue,
    );
    expect(p.permissions).toEqual([]);
    expect(p.branches.map((b) => b.id)).toEqual(['old']);
    expect(holdsPermission(p, 'a.view')).toBe(false);
  });
});
