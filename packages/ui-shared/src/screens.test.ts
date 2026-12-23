import { describe, expect, it } from 'vitest';
import type { components } from '@club/contracts';
import { selectBranch, selectableBranches } from './branches.js';
import { canOpenScreen } from './screens.js';

describe('canOpenScreen', () => {
  it('always opens home', () => {
    expect(canOpenScreen(undefined, 'home')).toBe(true);
  });

  it('needs an organization-wide grant for organization screens', () => {
    const oneBranch = [{ permission: 'operators.view', allBranches: false, branchIds: ['a'] }];
    expect(canOpenScreen(oneBranch, 'operators')).toBe(false);
    expect(canOpenScreen([{ permission: 'operators.view', allBranches: true }], 'operators')).toBe(
      true,
    );
  });

  it('opens branches with a grant for any branch', () => {
    const grants = [{ permission: 'branches.view', allBranches: false, branchIds: ['a'] }];
    expect(canOpenScreen(grants, 'branches')).toBe(true);
    expect(canOpenScreen(grants, 'organization')).toBe(false);
  });
});

describe('branch selection', () => {
  const branch = (id: string, status: 'active' | 'archived'): components['schemas']['Branch'] => ({
    id,
    code: id,
    name: id,
    status,
    version: 1,
  });
  const list = [branch('old', 'archived'), branch('a', 'active'), branch('b', 'active')];

  it('leaves out archived branches', () => {
    expect(selectableBranches(list).map((b) => b.id)).toEqual(['a', 'b']);
  });

  it('keeps the remembered branch, else takes the first one', () => {
    expect(selectBranch(list, 'b')?.id).toBe('b');
    expect(selectBranch(list, 'old')?.id).toBe('a');
    expect(selectBranch(list, undefined)?.id).toBe('a');
    expect(selectBranch([], 'a')).toBeUndefined();
  });
});
