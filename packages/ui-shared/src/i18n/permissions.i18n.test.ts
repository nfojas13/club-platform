import { PERMISSION_KEYS } from '@club/contracts';
import { describe, expect, it } from 'vitest';
import { areaMessageKey, LANGUAGES, permissionMessageKey, resources } from './index.js';

const areas = [...new Set(PERMISSION_KEYS.map((key) => key.split('.')[0]!))];

describe.each(LANGUAGES)('permission descriptions in %s', (language) => {
  const { area, permission } = resources[language].permissionSets;
  const described = Object.entries(permission).flatMap(([name, actions]) =>
    Object.entries(actions as Record<string, string>)
      .filter(([, text]) => text.trim() !== '')
      .map(([action]) => `${name}.${action}`),
  );

  it('has one for every permission key of the contract, and no other', () => {
    expect(described.sort()).toEqual([...PERMISSION_KEYS].sort());
  });

  it('names every area, and no other', () => {
    expect(Object.keys(area).sort()).toEqual([...areas].sort());
    expect(Object.values(area).filter((text) => text.trim() === '')).toEqual([]);
  });
});

describe('message keys', () => {
  it('finds every key and area, and nothing for an unknown one', () => {
    expect(PERMISSION_KEYS.filter((key) => !permissionMessageKey(key))).toEqual([]);
    expect(areas.filter((name) => !areaMessageKey(name))).toEqual([]);
    expect(permissionMessageKey('hosts.toString')).toBeUndefined();
    expect(permissionMessageKey('robots.view')).toBeUndefined();
    expect(areaMessageKey('toString')).toBeUndefined();
  });
});
