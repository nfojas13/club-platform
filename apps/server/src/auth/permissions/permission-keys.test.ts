import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { OWNER_ONLY_PERMISSION_KEYS, PERMISSION_KEYS } from '@club/contracts';
import { describe, expect, it } from 'vitest';
import { loadContractOperations, operationsOf } from './contract-operations.js';
import { RequirePermission } from './decorators.js';
import { PLANNED_OPERATIONS } from './planned-operations.js';
import { PermissionSnapshot } from './permission.service.js';
import { OWNER_ONLY_KEYS, buildGrants } from '@club/domain';

const catalogue = new Set<string>(PERMISSION_KEYS);
const buildGrantsForTest = (rows: { owner?: boolean }[]) =>
  buildGrants(
    catalogue,
    rows.map((r) => ({ branchId: null, systemKey: r.owner === true ? 'owner' : null, keys: [] })),
  );

describe('permission catalogue', () => {
  it('every key of the contract enum is known to the evaluator, and the Owner holds all but the owner-only ones', () => {
    const file = createRequire(import.meta.url).resolve('@club/contracts/openapi.json');
    const doc = JSON.parse(readFileSync(file, 'utf8')) as {
      components: { schemas: { PermissionKey: { enum: string[] } } };
    };
    const contractKeys = doc.components.schemas.PermissionKey.enum;
    expect([...contractKeys].sort()).toEqual([...PERMISSION_KEYS].sort());
    const owner = new PermissionSnapshot('o', buildGrantsForTest([{ owner: true }]));
    const nobody = new PermissionSnapshot('n', buildGrantsForTest([]));
    for (const key of contractKeys) {
      // `has` throws for a key the evaluator does not know.
      const ownerOnly = (OWNER_ONLY_PERMISSION_KEYS as readonly string[]).includes(key);
      expect(owner.has(key as (typeof PERMISSION_KEYS)[number], null)).toBe(!ownerOnly);
      expect(nobody.has(key as (typeof PERMISSION_KEYS)[number], null)).toBe(false);
    }
  });

  it('the domain and the contract name the same owner-only keys', () => {
    expect([...OWNER_ONLY_KEYS]).toEqual([...OWNER_ONLY_PERMISSION_KEYS]);
  });

  it('an unknown key is refused loudly instead of silently denied', () => {
    const snapshot = new PermissionSnapshot('o', buildGrantsForTest([]));
    expect(() => snapshot.has('nope.nope' as never, null)).toThrow(/Unknown permission key/);
    expect(() => RequirePermission('nope.nope' as never, 'organization')).toThrow(
      /unknown permission key/,
    );
  });

  it('a branch-filtered route declares exactly one way of scoping', () => {
    expect(() => RequirePermission('branches.view', 'branch-filtered')).toThrow(/exactly one/);
    expect(() =>
      RequirePermission('branches.view', 'branch-filtered', {
        list: true,
        resources: [{ type: 'b', param: 'id' }],
      }),
    ).toThrow(/exactly one/);
  });

  it('the contract allows a pending password change on exactly these operations', () => {
    const open = loadContractOperations()
      .filter((o) => o.access.kind !== 'public' && o.access.allowedWhilePasswordChange)
      .map((o) => `${o.method} ${o.path}`)
      .sort();
    expect(open).toEqual([
      'GET /api/v1/auth/activity',
      'GET /api/v1/auth/me',
      'POST /api/v1/auth/activity',
      'POST /api/v1/auth/change-password',
      'POST /api/v1/auth/logout',
    ]);
  });

  it('a resource is only allowed for branch-filtered routes', () => {
    expect(() => RequirePermission('branches.view', 'organization', { list: true })).toThrow(
      /branch-filtered/,
    );
  });

  it('every planned operation is one of the contract, so a stale or mistyped line shows', () => {
    const file = createRequire(import.meta.url).resolve('@club/contracts/openapi.json');
    const doc = JSON.parse(readFileSync(file, 'utf8')) as {
      paths: Record<string, Record<string, { operationId?: string }>>;
    };
    const known = Object.values(doc.paths).flatMap((item) =>
      Object.values(item).map((op) => op.operationId),
    );
    expect([...PLANNED_OPERATIONS].filter((id) => !known.includes(id))).toEqual([]);
    // Nothing else is left out: what is served plus what is planned is the whole contract.
    const served = loadContractOperations().map((op) => op.operationId);
    expect([...served, ...PLANNED_OPERATIONS].sort()).toEqual(known.sort());
  });

  it('reads an x-device operation as the device audience', () => {
    const file = createRequire(import.meta.url).resolve('@club/contracts/openapi.json');
    const all = operationsOf(JSON.parse(readFileSync(file, 'utf8')) as object);
    const access = (id: string) => all.find((op) => op.operationId === id)?.access.kind;
    expect(access('clientLogin')).toBe('device');
    expect(access('getDeviceSelf')).toBe('device');
    expect(access('getLiveMap')).toBe('permission');
  });

  it('every operation of the real contract has a valid access mark', () => {
    const operations = loadContractOperations();
    expect(operations.length).toBeGreaterThan(30);
    expect(operations.filter((o) => o.access.kind === 'public').map((o) => o.path)).toContain(
      '/api/v1/auth/login',
    );
  });
});
