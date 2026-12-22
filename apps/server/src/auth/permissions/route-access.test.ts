import { describe, expect, it } from 'vitest';
import type { ContractOperation } from './contract-operations.js';
import { normalizePath } from './contract-operations.js';
import type { AccessMark } from './decorators.js';
import { checkRouteAccess, unimplementedOperations, type RegisteredRoute } from './route-access.js';

const route = (
  method: string,
  path: string,
  mark: AccessMark | undefined,
  markOnClass = false,
): RegisteredRoute => ({ method, path, handler: 'C.h', mark, markOnClass });
const perm = (
  extra: Partial<Extract<AccessMark, { kind: 'permission' }>> = {},
): Extract<AccessMark, { kind: 'permission' }> => ({
  kind: 'permission',
  key: 'branches.view',
  scope: 'branch-filtered',
  allowedWhilePasswordChange: false,
  resources: [{ type: 'branch', param: 'id' }],
  ...extra,
});
const contract: ContractOperation[] = [
  {
    method: 'GET',
    path: '/api/v1/things/{}',
    operationId: 'getThing',
    access: {
      kind: 'permission',
      key: 'branches.view',
      scope: 'branch-filtered',
      allowedWhilePasswordChange: false,
    },
  },
  {
    method: 'GET',
    path: '/api/v1/a/{}/b/{}',
    operationId: 'getAB',
    access: {
      kind: 'permission',
      key: 'branches.view',
      scope: 'branch-filtered',
      allowedWhilePasswordChange: false,
    },
  },
  { method: 'GET', path: '/api/v1/open', operationId: 'open', access: { kind: 'public' } },
  {
    method: 'GET',
    path: '/api/v1/me',
    operationId: 'me',
    access: { kind: 'any-operator', allowedWhilePasswordChange: true },
  },
];
const check = (routes: RegisteredRoute[], hasResolver = true) =>
  checkRouteAccess({ routes, contract, hasResolver: () => hasResolver }).map((f) => f.problem);
const pub: AccessMark = { kind: 'public' };

describe('checkRouteAccess', () => {
  it('accepts routes that match the contract', () => {
    expect(
      check([
        route('GET', '/api/v1/things/:id', perm()),
        route('GET', '/api/v1/open', pub),
        route('GET', '/api/v1/me', { kind: 'any-operator', allowedWhilePasswordChange: true }),
      ]),
    ).toEqual([]);
  });

  it('finds a route without a mark', () => {
    expect(check([route('GET', '/api/v1/open', undefined)])).toEqual(['unmarked']);
  });

  it('finds a mark that differs from the contract: public vs permission, key, scope', () => {
    expect(check([route('GET', '/api/v1/open', perm())])).toEqual(['differs_from_contract']);
    expect(check([route('GET', '/api/v1/things/:id', pub)])).toEqual(['differs_from_contract']);
    expect(check([route('GET', '/api/v1/things/:id', perm({ key: 'branches.manage' }))])).toEqual([
      'differs_from_contract',
    ]);
    expect(
      check([
        route('GET', '/api/v1/things/:id', perm({ scope: 'organization', resources: undefined })),
      ]),
    ).toEqual(['differs_from_contract']);
  });

  it('cross-checks the password-change flag exactly, both ways', () => {
    expect(
      check([
        route('GET', '/api/v1/me', { kind: 'any-operator', allowedWhilePasswordChange: false }),
      ]),
    ).toEqual(['differs_from_contract']);
    expect(
      check([route('GET', '/api/v1/things/:id', perm({ allowedWhilePasswordChange: true }))]),
    ).toEqual(['differs_from_contract']);
  });

  it('finds a route that is not in the contract, including a method difference', () => {
    expect(check([route('GET', '/api/v1/secret', pub)])).toEqual(['not_in_contract']);
    expect(check([route('POST', '/api/v1/open', pub)])).toEqual(['not_in_contract']);
  });

  it('refuses a public mark that comes from the controller class', () => {
    expect(check([route('GET', '/api/v1/open', pub, true)])).toEqual(['class_level_public']);
  });

  it('finds a record route that names no resource, and a resource without a resolver', () => {
    const noResource = perm({ resources: undefined, list: true });
    expect(check([route('GET', '/api/v1/things/:id', noResource)])).toEqual(['unscoped_record']);
    expect(check([route('GET', '/api/v1/things/:id', perm())], false)).toEqual(['no_resolver']);
    const body = perm({
      resources: undefined,
      branchFrom: { source: 'body', field: 'b', type: 'x' },
    });
    expect(check([route('GET', '/api/v1/open', body)], false)).toEqual([
      'no_resolver',
      'differs_from_contract',
    ]);
  });

  it('refuses a route whose path parameters are not all covered by a resource', () => {
    const one = perm({ resources: [{ type: 'branch', param: 'a' }] });
    expect(check([route('GET', '/api/v1/a/:a/b/:b', one)])).toEqual(['uncovered_parameter']);
    const both = perm({
      resources: [
        { type: 'branch', param: 'a' },
        { type: 'branch', param: 'b' },
      ],
    });
    expect(check([route('GET', '/api/v1/a/:a/b/:b', both)])).toEqual([]);
  });

  it('refuses list:true on a route that is not a GET', () => {
    const list = perm({ resources: undefined, list: true });
    expect(check([route('GET', '/api/v1/things/:id', list)])).toContain('unscoped_record');
    const post = checkRouteAccess({
      routes: [route('POST', '/api/v1/open', list)],
      contract: [
        {
          method: 'POST',
          path: '/api/v1/open',
          operationId: 'p',
          access: {
            kind: 'permission',
            key: 'branches.view',
            scope: 'branch-filtered',
            allowedWhilePasswordChange: false,
          },
        },
      ],
      hasResolver: () => true,
    });
    expect(post.map((f) => f.problem)).toEqual(['list_on_write']);
  });

  it('refuses a write whose branchFrom is not required, and accepts required or a GET', () => {
    const from = (required: boolean | undefined) =>
      perm({
        resources: undefined,
        branchFrom: { source: 'body', field: 'branchId', type: 'branch', required },
      });
    const op = (method: string): ContractOperation => ({
      method,
      path: '/api/v1/open',
      operationId: 'x',
      access: {
        kind: 'permission',
        key: 'branches.view',
        scope: 'branch-filtered',
        allowedWhilePasswordChange: false,
      },
    });
    const run = (method: string, required: boolean | undefined) =>
      checkRouteAccess({
        routes: [route(method, '/api/v1/open', from(required))],
        contract: [op(method)],
        hasResolver: () => true,
      }).map((f) => f.problem);
    expect(run('POST', undefined)).toEqual(['branchfrom_not_required_on_write']);
    expect(run('PATCH', false)).toEqual(['branchfrom_not_required_on_write']);
    expect(run('POST', true)).toEqual([]);
    expect(run('GET', undefined)).toEqual([]);
  });

  it('lists contract operations without a route', () => {
    const missing = unimplementedOperations([route('GET', '/api/v1/open', pub)], contract);
    expect(missing.map((o) => o.operationId)).toEqual(['getThing', 'getAB', 'me']);
  });

  it('normalizes parameter styles and slashes', () => {
    expect(normalizePath('/api/v1//a/:id/b/{other}/')).toBe('/api/v1/a/{}/b/{}');
  });
});
