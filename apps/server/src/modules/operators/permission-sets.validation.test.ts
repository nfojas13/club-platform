import { PERMISSION_KEYS } from '@club/contracts';
import { describe, expect, it } from 'vitest';
import {
  createPermissionSetBody,
  updatePermissionSetBody,
  versionQuery,
} from './permission-sets.validation.js';
import { isStorableName } from './validation.js';

describe('permission set names', () => {
  it.each(['Cashier', 'Shift lead (night)', 'Tagapamahala ñ', 'x'.repeat(100), '🎮'.repeat(100)])(
    'accepts %s',
    (name) => expect(isStorableName(name)).toBe(true),
  );

  it.each([
    ['empty', ''],
    ['101 characters', 'x'.repeat(101)],
    ['NUL', 'a\u0000b'],
    ['tab', 'a\tb'],
    ['C1 control', 'a\u0085b'],
    ['bidirectional override', 'a\u202eb'],
    ['leading space', ' a'],
    ['trailing no-break space', 'a\u00a0'],
    ['only spaces', '   '],
    ['two spaces', 'a  b'],
    ['zero width space', 'a\u200bb'],
    ['soft hyphen', 'a\u00adb'],
    ['variation selector', 'a\ufe0f'],
    ['tag character', 'a\u{e0041}'],
    ['lone surrogate', 'a\ud800'],
  ])('refuses %s', (_label, name) => expect(isStorableName(name)).toBe(false));
});

describe('permission set bodies', () => {
  const ok = (permissions: unknown) =>
    createPermissionSetBody.safeParse({ name: 'A', permissions }).success;

  it('takes only keys of the catalogue, each once', () => {
    expect(ok([])).toBe(true);
    expect(ok([...PERMISSION_KEYS])).toBe(true);
    expect(ok(['hosts.fly'])).toBe(false);
    expect(ok(['hosts.view', 'hosts.view'])).toBe(false);
    expect(ok(['hosts.view\u0000'])).toBe(false);
    expect(ok('hosts.view')).toBe(false);
  });

  it('refuses unknown fields, a missing version and a bad version query', () => {
    expect(
      createPermissionSetBody.safeParse({ name: 'A', permissions: [], systemKey: 'owner' }).success,
    ).toBe(false);
    expect(updatePermissionSetBody.safeParse({ name: 'A' }).success).toBe(false);
    expect(updatePermissionSetBody.safeParse({ version: 1 }).success).toBe(true);
    for (const version of ['0', '-1', '1.5', 'abc', '99999999999', '2147483648', ''])
      expect(versionQuery.safeParse({ version }).success).toBe(false);
    expect(versionQuery.safeParse({ version: '7' })).toMatchObject({ data: { version: 7 } });
    expect(versionQuery.safeParse({}).success).toBe(false);
  });
});
