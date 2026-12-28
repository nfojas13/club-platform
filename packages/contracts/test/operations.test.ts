// The generator refuses an operation that does not say who may call it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadContract } from '../scripts/sources.ts';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'club-operations-test-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const PROBLEM = { $ref: '#/components/responses/Problem' };
const RESPONSES = { 200: { description: 'ok' }, 401: PROBLEM, 403: PROBLEM, default: PROBLEM };
const SECURED = { operationId: 'a', security: [{ B: [] }], responses: RESPONSES };

function load(operation: object, schemas: object = {}, extra: object = {}) {
  fs.mkdirSync(path.join(root, 'openapi'), { recursive: true });
  fs.mkdirSync(path.join(root, 'schemas'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'openapi/openapi.json'),
    JSON.stringify({
      openapi: '3.1.1',
      info: { title: 'T', version: '1' },
      paths: { '/a': { get: operation } },
      components: { responses: { Problem: { description: 'p' } } },
      ...extra,
    }),
  );
  const keys = { PermissionKey: { type: 'string', enum: ['hosts.view'] }, ...schemas };
  fs.writeFileSync(path.join(root, 'schemas/a.schema.json'), JSON.stringify({ $defs: keys }));
  return loadContract(root);
}

it('accepts each of the three ways to declare access', () => {
  expect(() => load({ ...SECURED, 'x-any-operator': true })).not.toThrow();
  expect(() =>
    load({
      ...SECURED,
      'x-required-permission': 'hosts.view',
      'x-permission-scope': 'organization',
    }),
  ).not.toThrow();
  expect(() =>
    load({ operationId: 'a', 'x-public': true, security: [], responses: { default: PROBLEM } }),
  ).not.toThrow();
});

it.each<[string, object, RegExp]>([
  ['no declaration', SECURED, /exactly one of/],
  ['two declarations', { ...SECURED, 'x-public': true, 'x-any-operator': true }, /exactly one of/],
  [
    'an unknown permission',
    { ...SECURED, 'x-required-permission': 'hosts.fly', 'x-permission-scope': 'organization' },
    /not a PermissionKey/,
  ],
  ['no scope', { ...SECURED, 'x-required-permission': 'hosts.view' }, /x-permission-scope must be/],
  [
    'a scope without a permission',
    { ...SECURED, 'x-any-operator': true, 'x-permission-scope': 'organization' },
    /belongs only with/,
  ],
  [
    'public without security []',
    { operationId: 'a', 'x-public': true, responses: { default: PROBLEM } },
    /security/,
  ],
  [
    'public with a scheme',
    { operationId: 'a', 'x-public': true, security: [{ B: [] }], responses: { default: PROBLEM } },
    /security/,
  ],
  [
    'x-public false',
    { operationId: 'a', 'x-public': false, security: [], responses: { default: PROBLEM } },
    /must be true/,
  ],
  [
    'an open operation that is not public',
    { ...SECURED, security: [], 'x-any-operator': true },
    /needs a security scheme/,
  ],
  [
    'no 401',
    { ...SECURED, 'x-any-operator': true, responses: { 403: PROBLEM, default: PROBLEM } },
    /401/,
  ],
  [
    'no 403',
    { ...SECURED, 'x-any-operator': true, responses: { 401: PROBLEM, default: PROBLEM } },
    /403/,
  ],
  [
    'no default response',
    { ...SECURED, 'x-any-operator': true, responses: { 401: PROBLEM, 403: PROBLEM } },
    /default Problem/,
  ],
  [
    'no operationId',
    { 'x-any-operator': true, security: [{ B: [] }], responses: RESPONSES },
    /operationId/,
  ],
])('refuses %s', (_, operation, message) => {
  expect(() => load(operation)).toThrow(message);
});

const DEVICE = { ...SECURED, security: [{ DeviceBearer: [] }], 'x-device': true };

it('accepts a device operation', () => {
  expect(() => load(DEVICE)).not.toThrow();
});

it.each<[string, object, RegExp]>([
  ['a device operation with another scheme', { ...DEVICE, security: [{ B: [] }] }, /must set/],
  [
    'a device operation that also takes an operator token',
    { ...DEVICE, security: [{ DeviceBearer: [] }, { B: [] }] },
    /must set/,
  ],
  [
    'an operator operation that takes a device token',
    { ...DEVICE, 'x-device': undefined, 'x-any-operator': true },
    /only a device operation/,
  ],
  ['both audiences', { ...DEVICE, 'x-any-operator': true }, /exactly one of/],
  ['x-device false', { ...DEVICE, 'x-device': false }, /x-device must be true/],
])('refuses %s', (_, operation, message) => {
  expect(() => load(operation)).toThrow(message);
});

it('refuses a permission when there is no PermissionKey enum', () => {
  expect(() =>
    load(
      { ...SECURED, 'x-required-permission': 'hosts.view', 'x-permission-scope': 'organization' },
      { PermissionKey: { type: 'string' } },
    ),
  ).toThrow(/not a PermissionKey/);
});

it('refuses a response that carries a secret', () => {
  const schema = { Out: { type: 'object', properties: { passwordHash: { type: 'string' } } } };
  const operation = {
    ...SECURED,
    'x-any-operator': true,
    responses: {
      ...RESPONSES,
      200: {
        description: 'ok',
        content: { 'application/json': { schema: { $ref: '#/$defs/Out' } } },
      },
    },
  };
  expect(() => load(operation, schema)).toThrow(/Out\.passwordHash/);
});

it('needs an audit action on a mutating operation, and refuses a bad one', () => {
  const post = (extra: object) => ({ ...SECURED, 'x-any-operator': true, ...extra });
  const loadPost = (operation: object) => {
    fs.mkdirSync(path.join(root, 'openapi'), { recursive: true });
    fs.mkdirSync(path.join(root, 'schemas'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'openapi/openapi.json'),
      JSON.stringify({
        openapi: '3.1.1',
        info: { title: 'T', version: '1' },
        paths: { '/a': { post: operation } },
        components: { responses: { Problem: { description: 'p' } } },
      }),
    );
    fs.writeFileSync(path.join(root, 'schemas/a.schema.json'), JSON.stringify({ $defs: {} }));
    return loadContract(root);
  };
  expect(() => loadPost(post({}))).toThrow(/x-audit-action/);
  expect(() => loadPost(post({ 'x-audit-action': 'Disabled' }))).toThrow(/x-audit-action/);
  expect(() => loadPost(post({ 'x-audit-action': 'operator.disabled' }))).not.toThrow();
});

it.each<[string, object, RegExp]>([
  [
    'x-allowed-while-password-change false',
    { ...SECURED, 'x-any-operator': true, 'x-allowed-while-password-change': false },
    /must be true/,
  ],
  [
    'x-internal-only without x-public',
    { ...SECURED, 'x-any-operator': true, 'x-internal-only': true },
    /belongs with x-public/,
  ],
])('refuses %s', (_, operation, message) => {
  expect(() => load(operation)).toThrow(message);
});
