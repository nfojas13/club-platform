import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { ANY_BRANCH_OPERATIONS } from './any-branch-operations.js';
import { loadContractOperations } from './contract-operations.js';
import { ACCESS_METADATA, RequirePermission, type AccessMark } from './decorators.js';
import { checkRouteAccess, type RegisteredRoute } from './route-access.js';

/** ADR 0027: "held in any branch" for the member operations, and for no other operation. */

const anyBranchOf = (operations: ReturnType<typeof loadContractOperations>) =>
  operations.filter((o) => o.access.kind === 'permission' && o.access.anyBranch === true);

const markOf = (decorator: MethodDecorator): AccessMark => {
  const handler = () => undefined;
  decorator({}, 'handler', { value: handler });
  return Reflect.getMetadata(ACCESS_METADATA, handler) as AccessMark;
};

describe('any branch (ADR 0027)', () => {
  it('rule-10 is used by the six member operations and by no other operation', () => {
    const found = anyBranchOf(loadContractOperations());
    expect(found.map((o) => o.operationId).sort()).toEqual([
      'disableCustomer',
      'enableCustomer',
      'getCustomer',
      'listCustomers',
      'resetCustomerPassword',
      'updateCustomer',
    ]);
    for (const op of found) {
      expect(op.path.startsWith('/api/v1/customers')).toBe(true);
      expect(op.access.kind === 'permission' && op.access.key.startsWith('customers.')).toBe(true);
    }
  });

  it('matches what the contract says in the description of each operation', () => {
    const file = createRequire(import.meta.url).resolve('@club/contracts/openapi.json');
    const document = JSON.parse(readFileSync(file, 'utf8')) as {
      paths: Record<string, Record<string, { operationId?: string; description?: string }>>;
    };
    const described = Object.values(document.paths)
      .flatMap((item) => Object.values(item))
      .filter((op) => op.description?.includes('Members belong to the whole club') === true)
      .map((op) => op.operationId);
    expect(described.sort()).toEqual([...ANY_BRANCH_OPERATIONS].sort());
  });

  it('refuses at start a route that claims any branch for another operation', () => {
    const route: RegisteredRoute = {
      method: 'GET',
      path: '/api/v1/branches/:branchId',
      handler: 'X.get',
      mark: markOf(RequirePermission('branches.view', 'branch-filtered', { anyBranch: true })),
      markOnClass: false,
    };
    const findings = checkRouteAccess({
      routes: [route],
      contract: loadContractOperations(),
      hasResolver: () => true,
    });
    expect(findings.map((f) => f.problem)).toEqual(['differs_from_contract']);
  });

  it('refuses a member route that does not claim it', () => {
    const route: RegisteredRoute = {
      method: 'GET',
      path: '/api/v1/customers',
      handler: 'X.list',
      mark: markOf(RequirePermission('customers.view', 'branch-filtered', { list: true })),
      markOnClass: false,
    };
    const findings = checkRouteAccess({
      routes: [route],
      contract: loadContractOperations(),
      hasResolver: () => true,
    });
    expect(findings.map((f) => f.problem)).toEqual(['differs_from_contract']);
  });

  it('cannot be combined with another scope or with organization scope', () => {
    expect(() => RequirePermission('customers.view', 'organization', { anyBranch: true })).toThrow(
      /branch-filtered/,
    );
    expect(() =>
      RequirePermission('customers.view', 'branch-filtered', { anyBranch: true, list: true }),
    ).toThrow(/exactly one/);
  });
});
