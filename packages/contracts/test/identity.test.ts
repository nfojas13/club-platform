// Phase 1 identity and organization contract (P1-05): coverage, permissions, secrets and examples.
import fs from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import {
  FREE_FORM_ALLOW_LIST,
  SECRET_ALLOW_LIST,
  UNAUDITED_OPERATIONS,
  findFreeFormObjects,
  findSecretProperties,
  looksSecret,
} from '../scripts/operations.ts';
import { loadContract, type JsonObject } from '../scripts/sources.ts';
import {
  EVENT_TYPES,
  NAME_FORBIDDEN_CHARACTERS,
  NAME_FORBIDDEN_CLASS,
  OWNER_ONLY_PERMISSION_KEYS,
  PERMISSION_KEYS,
  WEB_IDLE_SIGN_OUT,
} from '../src/index.ts';
import { PHASE_2 } from './phase-2-operations.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const { document } = loadContract(ROOT);
const paths = document.paths as Record<string, Record<string, JsonObject>>;

const operations = Object.entries(paths).flatMap(([route, item]) =>
  Object.entries(item).map(([method, operation]) => ({
    key: `${method.toUpperCase()} ${route}`,
    route,
    method,
    operation,
  })),
);
const find = (key: string) => operations.find((entry) => entry.key === key)?.operation;

/** Every Phase 1 row of 06 section 2, with the permission it needs. */
const PHASE_1: [string, string][] = [
  ['POST /auth/login', 'public'],
  ['POST /auth/refresh', 'public'],
  ['POST /auth/mobile/login', 'public'],
  ['POST /auth/mobile/refresh', 'public'],
  ['POST /auth/logout', 'any'],
  ['GET /auth/me', 'any'],
  ['GET /auth/activity', 'any'],
  ['POST /auth/activity', 'any'],
  ['POST /auth/change-password', 'any'],
  ['GET /auth/sessions', 'any'],
  ['DELETE /auth/sessions/{sessionId}', 'any'],
  ['GET /operators', 'operators.view'],
  ['POST /operators', 'operators.manage'],
  ['GET /operators/{operatorId}', 'operators.view'],
  ['PATCH /operators/{operatorId}', 'operators.manage'],
  ['POST /operators/{operatorId}/reset-password', 'operators.manage'],
  ['POST /operators/{operatorId}/disable', 'operators.manage'],
  ['POST /operators/{operatorId}/enable', 'operators.manage'],
  ['POST /operators/{operatorId}/unlock-login', 'operators.manage'],
  ['GET /operators/{operatorId}/sessions', 'operators.manage'],
  ['DELETE /operators/{operatorId}/sessions', 'operators.manage'],
  ['PUT /operators/{operatorId}/assignments', 'operators.manage'],
  ['GET /permissions', 'operators.view'],
  ['GET /permission-sets', 'operators.view'],
  ['POST /permission-sets', 'permission_sets.manage'],
  ['PATCH /permission-sets/{permissionSetId}', 'permission_sets.manage'],
  ['DELETE /permission-sets/{permissionSetId}', 'permission_sets.manage'],
  ['GET /permission-sets/{permissionSetId}', 'operators.view'],
  ['GET /permission-sets/{permissionSetId}/operators', 'operators.view'],
  ['GET /time-zones', 'organization.view'],
  ['GET /organization', 'organization.view'],
  ['PATCH /organization', 'organization.manage'],
  ['GET /branches', 'branches.view'],
  ['POST /branches', 'branches.manage'],
  ['GET /branches/{branchId}', 'branches.view'],
  ['PATCH /branches/{branchId}', 'branches.manage'],
  ['POST /branches/{branchId}/archive', 'branches.manage'],
  ['GET /audit-log', 'audit.view'],
  ['GET /health/live', 'public'],
  ['GET /health/ready', 'public'],
  ['GET /metrics', 'public'],
  ['GET /status', 'public'],
];

describe('coverage of 06 section 2, Phases 1 and 2', () => {
  const ALL = [...PHASE_1, ...PHASE_2];

  it('has exactly the operations of these phases', () => {
    expect(operations.map((entry) => entry.key).sort()).toEqual(ALL.map(([key]) => key).sort());
  });

  it.each(ALL)('%s declares %s', (key, access) => {
    const operation = find(key);
    if (access === 'public') expect(operation).toMatchObject({ 'x-public': true, security: [] });
    else if (access === 'any') expect(operation).toMatchObject({ 'x-any-operator': true });
    else if (access === 'device') expect(operation).toMatchObject({ 'x-device': true });
    else expect(operation).toMatchObject({ 'x-required-permission': access });
  });

  it.each(operations.map((entry) => [entry.key, entry.operation] as const))(
    '%s has a success response and the shared error responses',
    (_, operation) => {
      const responses = operation.responses as JsonObject;
      expect(Object.keys(responses).some((code) => /^2\d\d$/.test(code))).toBe(true);
      expect(responses.default).toEqual({ $ref: '#/components/responses/Problem' });
      if (operation['x-public'] !== true) {
        if (operation.operationId === 'logoutOperator') {
          // The one 401 that also clears the cookie.
          expect(JSON.stringify(responses['401'])).toContain('Max-Age=0');
        } else {
          expect(responses['401']).toEqual({ $ref: '#/components/responses/Unauthorized' });
        }
        expect(responses['403']).toEqual({ $ref: '#/components/responses/Forbidden' });
      }
      if (operation.requestBody) expect(responses['400']).toBeDefined();
    },
  );

  it.each(operations.filter((entry) => entry.route.includes('{')))(
    '$key declares 404',
    ({ operation }) => {
      expect((operation.responses as JsonObject)['404']).toBeDefined();
    },
  );

  // 06 section 1: Idempotency-Key on command POSTs. Login and refresh hold tokens that must not be
  // stored, and logout has nothing to repeat.
  const NO_KEY = [
    'POST /auth/login',
    'POST /auth/refresh',
    'POST /auth/mobile/login',
    'POST /auth/mobile/refresh',
    'POST /auth/logout',
    // Repeating the activity signal is harmless.
    'POST /auth/activity',
    // A PC: hello, sign-in and sign-out cannot act twice (one device per address, one session per
    // seat), and the token response must not be stored (ADR 0027).
    'POST /devices/hello',
    'POST /devices/token',
    'POST /client/login',
    'POST /client/change-password',
    'POST /client/guest',
    'POST /client/logout',
    'POST /client/staff-unlock',
    // Its response holds the setup key, which must not be stored.
    'POST /branches/{branchId}/setup-codes',
  ];
  it.each(operations.filter((entry) => entry.method === 'post'))(
    '$key uses an Idempotency-Key as 06 requires',
    ({ key, operation }) => {
      const keyed = JSON.stringify(operation.parameters ?? []).includes('/IdempotencyKey');
      expect(keyed).toBe(!NO_KEY.includes(key));
      if (keyed) {
        expect((operation.responses as JsonObject)['422']).toBeDefined();
      }
    },
  );
});

describe('permissions', () => {
  const doc = fs.readFileSync(path.join(ROOT, '../../docs/architecture/06-api-surface.md'), 'utf8');
  const section = doc.slice(doc.indexOf('## 4. Permissions'), doc.indexOf('Suggested presets'));
  const rows = section.split('\n').filter((line) => /^\| [A-Z]/.test(line) && line.includes('`'));
  const documented = rows.flatMap((row) =>
    [...row.matchAll(/`([a-z_]+\.[a-z_]+)`/g)].map((match) => match[1]),
  );

  it('has every key of 06 section 4, in the same order, as an enum', () => {
    const schema = document.components.schemas.PermissionKey as JsonObject;
    expect(documented.length).toBeGreaterThan(50);
    expect(schema.enum).toEqual(documented);
    expect(PERMISSION_KEYS).toEqual(documented);
  });

  it('has no duplicate key', () => {
    expect(new Set(PERMISSION_KEYS).size).toBe(PERMISSION_KEYS.length);
  });

  it('uses the open PermissionName in responses and the enum only in requests', () => {
    const schemas = document.components.schemas;
    const users = Object.entries(schemas)
      .filter(([, schema]) =>
        JSON.stringify(schema).includes('#/components/schemas/PermissionKey"'),
      )
      .map(([name]) => name);
    expect(users.sort()).toEqual(['CreatePermissionSetRequest', 'UpdatePermissionSetRequest']);
  });

  it('keeps the operation permissions inside the catalogue', () => {
    for (const { operation } of operations) {
      const permission = operation['x-required-permission'];
      if (typeof permission === 'string') expect(PERMISSION_KEYS).toContain(permission);
    }
  });

  it('declares a scope for every permission', () => {
    for (const { key, operation } of operations) {
      if ('x-required-permission' in operation) {
        expect(['organization', 'branch-filtered'], key).toContain(operation['x-permission-scope']);
      }
    }
  });

  it('announces revocation on the manager socket', () => {
    expect(EVENT_TYPES).toContain('operator_session.revoked');
  });
});

describe('secrets', () => {
  it('finds none in any response or event, except the allow-list', () => {
    expect(findSecretProperties(document)).toEqual([]);
  });

  it('needs every allow-list entry', () => {
    const used = new Set<string>();
    findSecretProperties(document, SECRET_ALLOW_LIST, used);
    expect([...used].sort()).toEqual([...SECRET_ALLOW_LIST].sort());
  });

  it('lets only the mobile responses carry a refresh token', () => {
    const refresh = SECRET_ALLOW_LIST.filter(
      (entry) => /refreshToken/.test(entry) && !entry.includes('.header.'),
    );
    expect(refresh).toHaveLength(4);
    expect(refresh.every((entry) => /^Mobile(Login|Refresh)Response\./.test(entry))).toBe(true);
    for (const name of ['LoginResponse', 'RefreshResponse']) {
      const schema = document.components.schemas[name] as JsonObject;
      const properties = Object.keys(schema.properties as JsonObject);
      expect(
        properties.filter(
          (property) => looksSecret(property) && !/^accessToken(ExpiresAt)?$/.test(property),
        ),
        name,
      ).toEqual([]);
    }
  });

  it('may carry passwords only in requests', () => {
    const requests = Object.entries(document.components.schemas).filter(([, schema]) =>
      JSON.stringify(schema).includes('"writeOnly":true'),
    );
    const passwords = requests.filter(([name]) => name.endsWith('Password'));
    expect(passwords.map(([name]) => name).sort()).toEqual([
      'LoginPassword',
      'MemberPassword',
      'Password',
    ]);
    // The other write-only values: the setup key and the staff unlock code.
    expect(
      requests
        .map(([name]) => name)
        .filter((name) => !name.endsWith('Password'))
        .sort(),
    ).toEqual(['SetupKey', 'StaffCode', 'StaffUnlockRequest']);
    const users = Object.entries(document.components.schemas)
      .filter(([, schema]) => JSON.stringify(schema).includes('schemas/Password"'))
      .map(([name]) => name)
      .sort();
    expect(users).toEqual([
      'ChangePasswordRequest',
      'CreateOperatorRequest',
      'ResetOperatorPasswordRequest',
    ]);
    const login = Object.entries(document.components.schemas)
      .filter(([, schema]) => JSON.stringify(schema).includes('schemas/LoginPassword"'))
      .map(([name]) => name)
      .sort();
    expect(login).toEqual([
      'ClientChangePasswordRequest',
      'ClientLoginRequest',
      'LoginRequest',
      'MobileLoginRequest',
    ]);
  });

  const secrets = (properties: JsonObject) => {
    const schema = { type: 'object', properties };
    const doc: JsonObject = {
      paths: {
        '/x': {
          get: {
            operationId: 'x',
            responses: {
              200: {
                content: { 'application/json': { schema: { $ref: '#/components/schemas/Out' } } },
              },
            },
          },
        },
      },
      components: { schemas: { Out: schema } },
    };
    return findSecretProperties(doc);
  };

  it.each([
    'password',
    'passwordHash',
    'password_hash',
    'pin',
    'pinHash',
    'hash',
    'secret',
    'clientSecret',
    'refreshToken',
    'refresh_token',
    'apiKey',
    'privateKey',
    'otp',
    'salt',
  ])('refuses a response property named %s', (name) => {
    expect(looksSecret(name)).toBe(true);
    expect(secrets({ [name]: { type: 'string' } })).toEqual([`Out.${name}`]);
  });

  it.each(['mapping', 'shipping', 'displayName', 'username', 'spinning', 'nextCursor'])(
    'does not refuse %s',
    (name) => {
      expect(secrets({ [name]: { type: 'string' } })).toEqual([]);
    },
  );

  it('allows a boolean flag such as mustChangePassword', () => {
    expect(secrets({ mustChangePassword: { type: 'boolean' } })).toEqual([]);
    expect(secrets({ password: { type: 'string' } })).toEqual(['Out.password']);
  });

  it('finds a secret in a nested, array, allOf and oneOf schema', () => {
    const nested = (schema: JsonObject) => {
      const doc: JsonObject = {
        paths: {},
        components: {
          responses: {
            R: {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Out' } } },
            },
          },
          schemas: {
            Out: schema,
            Inner: { type: 'object', properties: { pin: { type: 'string' } } },
          },
        },
      };
      return findSecretProperties(doc);
    };
    const inner = { $ref: '#/components/schemas/Inner' };
    expect(nested({ type: 'object', properties: { a: inner } })).toEqual(['Inner.pin']);
    expect(nested({ type: 'object', properties: { a: { type: 'array', items: inner } } })).toEqual([
      'Inner.pin',
    ]);
    expect(nested({ allOf: [inner] })).toEqual(['Inner.pin']);
    expect(nested({ oneOf: [inner, { type: 'null' }] })).toEqual(['Inner.pin']);
    expect(nested({ type: 'object', additionalProperties: inner })).toEqual(['Inner.pin']);
  });

  it('honours a deliberate allow-list entry', () => {
    const doc: JsonObject = {
      paths: {},
      components: {
        responses: {
          R: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Out' } } } },
        },
        schemas: { Out: { type: 'object', properties: { refreshToken: { type: 'string' } } } },
      },
    };
    expect(findSecretProperties(doc, ['Out.refreshToken'])).toEqual([]);
    expect(findSecretProperties(doc, [])).toEqual(['Out.refreshToken']);
  });
});

describe('web refresh cookie', () => {
  const headers = (key: string) =>
    ((find(key)?.responses as JsonObject)['200'] as JsonObject).headers as JsonObject;

  it.each(['POST /auth/login', 'POST /auth/refresh'])('%s sets it with safe attributes', (key) => {
    const description = JSON.stringify(headers(key)['Set-Cookie']);
    for (const attribute of [
      'HttpOnly',
      'Secure',
      'SameSite=Strict',
      'Path=/api/v1/auth',
      '__Secure-club_refresh',
    ]) {
      expect(description).toContain(attribute);
    }
  });

  it('requires the anti-CSRF header and the cookie on web refresh', () => {
    expect(JSON.stringify(find('POST /auth/refresh')?.parameters)).toMatch(
      /CsrfHeader.*RefreshCookie/,
    );
    const parameters = document.components.parameters as JsonObject;
    expect(parameters.RefreshCookie).toMatchObject({ in: 'cookie', required: true });
    expect(parameters.CsrfHeader).toMatchObject({ in: 'header', required: true });
  });

  it('keeps tokens off the mobile and web response of other operations', () => {
    for (const { key, operation } of operations) {
      if (['POST /auth/mobile/login', 'POST /auth/mobile/refresh'].includes(key)) continue;
      expect(JSON.stringify(operation.responses), key).not.toMatch(/Mobile(Login|Refresh)Response/);
    }
  });
});

describe('examples', () => {
  const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
  addFormats.default(ajv);
  ajv.addVocabulary(Object.keys(document));
  ajv.addSchema(document, 'api');
  const folder = path.join(ROOT, 'examples/identity');
  const files = fs.readdirSync(folder).sort();

  it.each(files)('%s is valid for the schema it is named after', (file) => {
    const schema = file.split('.')[0] ?? '';
    const validate = ajv.getSchema(`api#/components/schemas/${schema}`);
    if (!validate) throw new Error(`No schema ${schema}`);
    const value = JSON.parse(fs.readFileSync(path.join(folder, file), 'utf8')) as unknown;
    expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
  });

  it('covers login, refresh and the rejection cases', () => {
    for (const name of [
      'LoginRequest.json',
      'LoginResponse.json',
      'RefreshResponse.json',
      'MobileLoginResponse.json',
      'MobileRefreshRequest.json',
      'MobileRefreshResponse.json',
      'Problem.invalid-credentials.json',
      'Problem.rate-limited.json',
    ]) {
      expect(files).toContain(name);
    }
  });

  it('keeps passwords and tokens out of the response examples', () => {
    for (const file of files.filter((name) => !(name.split('.')[0] ?? '').endsWith('Request'))) {
      const content = fs.readFileSync(path.join(folder, file), 'utf8');
      const properties = [...content.matchAll(/"([A-Za-z_]+)":/g)].map((match) => match[1] ?? '');
      const schema = file.split('.')[0] ?? '';
      const allowed = SECRET_ALLOW_LIST.filter((entry) => entry.startsWith(`${schema}.`)).map(
        (entry) => entry.split('.')[1],
      );
      for (const name of properties) {
        if (looksSecret(name) && name !== 'mustChangePassword') expect(allowed).toContain(name);
      }
    }
  });

  it.each([
    ['LoginRequest', { username: 'ab', password: 'correct horse battery staple' }],
    ['LoginRequest', { username: 'maria', password: '' }],
    ['LoginRequest', { username: 'maria', password: 'x'.repeat(129) }],
    ['LoginRequest', { username: 'maria', password: 'x', nickname: 'unknown field' }],
    ['CreateOperatorRequest', { username: 'juan', displayName: 'J', temporaryPassword: 'short' }],
    ['MobileLoginRequest', { username: 'maria', password: 'x', deviceLabel: 'a\u202eb' }],
    ['MobileRefreshRequest', {}],
    ['ReplaceAssignmentsRequest', { assignments: [] }],
    ['CreatePermissionSetRequest', { name: 'x', permissions: ['hosts.fly'] }],
    ['CreatePermissionSetRequest', { name: 'x', permissions: ['hosts.view', 'hosts.view'] }],
    ['CreateBranchRequest', { code: 'qc', name: 'Quezon City' }],
    ['LoginResponse', { accessToken: 'a' }],
  ])('refuses an invalid %j', (schema, value) => {
    const validate = ajv.getSchema(`api#/components/schemas/${schema}`);
    expect(validate?.(value)).toBe(false);
  });
});

const describe_ = (key: string) => {
  const text = find(key)?.description;
  return typeof text === 'string' ? text : '';
};
const refs = (value: unknown) => JSON.stringify(value);

describe('hardening from the P1-05 reviews', () => {
  it('stops one operator taking over another (H1)', () => {
    for (const key of [
      'POST /operators/{operatorId}/reset-password',
      'POST /operators/{operatorId}/disable',
      'POST /operators/{operatorId}/enable',
      'DELETE /operators/{operatorId}/sessions',
      'PUT /operators/{operatorId}/assignments',
    ]) {
      expect(describe_(key), key).toContain('target_outranks_caller');
      expect(describe_(key), key).toContain('owner_required');
    }
    expect(describe_('PUT /operators/{operatorId}/assignments')).toContain(
      'cannot_grant_permission',
    );
  });

  it('lets only an owner unlock a login, never their own (P1-37)', () => {
    const text = describe_('POST /operators/{operatorId}/unlock-login');
    expect(text).toContain('owner_required');
    expect(text).toContain('cannot_modify_self');
    const request = document.components.schemas.UnlockOperatorLoginRequest as JsonObject;
    expect(request.required).toEqual(['reason']);
    expect(request.additionalProperties).toBe(false);
  });

  it('declares 409 on every operation that writes', () => {
    const writes = operations.filter((entry) => entry.method !== 'get');
    expect(writes.length).toBeGreaterThan(20);
    for (const { key, operation } of writes) {
      expect((operation.responses as JsonObject)['409'], key).toBeDefined();
    }
  });

  it('describes login throttling that a stranger cannot abuse (H2)', () => {
    const text = describe_('POST /auth/login');
    for (const part of [
      'per (username, IP)',
      'per username',
      'per IP',
      'lower-cased',
      'never a hard lock',
    ]) {
      expect(text).toContain(part);
    }
  });

  it('keeps the session family stable and bounded (H3)', () => {
    const session = document.components.schemas.OperatorSession as JsonObject;
    expect(session.required).toContain('absoluteExpiresAt');
    expect(refs(session)).toContain('sid of the JWT');
    expect(describe_('POST /auth/refresh')).toContain('one atomic conditional update');
    expect(describe_('POST /auth/refresh')).toContain('min(idle expiry, absolute expiry)');
    expect(describe_('POST /auth/mobile/refresh')).toContain('SHA-256');
  });

  it('serves health and metrics only on the internal listener (H4)', () => {
    for (const key of ['GET /health/live', 'GET /health/ready', 'GET /metrics']) {
      expect(find(key)).toMatchObject({ 'x-public': true, 'x-internal-only': true });
      expect(describe_(key)).toContain('internal listener');
      expect(describe_(key)).toContain('answers 404');
    }
    const ready = (find('GET /health/ready')?.responses as JsonObject)['200'];
    expect(refs(ready)).toContain('HealthStatus');
  });

  const noStore = (response: unknown): boolean => {
    const resolved = (
      isRef(response)
        ? (document.components.responses as JsonObject)[
            response.$ref.replace('#/components/responses/', '')
          ]
        : response
    ) as JsonObject;
    const headers = (resolved.headers ?? {}) as JsonObject;
    return (
      refs(headers['Cache-Control']) === '{"$ref":"#/components/headers/CacheControl"}' &&
      refs(headers.Pragma) === '{"$ref":"#/components/headers/Pragma"}'
    );
  };
  const isRef = (value: unknown): value is { $ref: string } =>
    typeof value === 'object' && value !== null && '$ref' in value;

  it('sends no-store on every /auth and /operators response (H5)', () => {
    const covered = operations.filter((entry) => /^\/(auth|operators)/.test(entry.route));
    expect(covered.length).toBeGreaterThan(15);
    for (const { key, operation } of covered) {
      for (const [code, response] of Object.entries(operation.responses as JsonObject)) {
        expect(noStore(response), `${key} ${code}`).toBe(true);
      }
    }
    const headers = document.components.headers as JsonObject;
    expect(headers.CacheControl).toMatchObject({ schema: { enum: ['no-store'] } });
    expect(headers.Pragma).toMatchObject({ schema: { enum: ['no-cache'] } });
  });

  it('expires temporary passwords (M1)', () => {
    const operator = document.components.schemas.Operator as JsonObject;
    expect(Object.keys(operator.properties as JsonObject)).toContain('mustChangeBy');
    expect(operator.required).not.toContain('mustChangeBy');
    expect(describe_('POST /operators/{operatorId}/enable')).toContain('mustChangePassword true');
  });

  it('names an audit action on every mutating operation (M3)', () => {
    for (const { key, method, operation } of operations) {
      if (method === 'get' || UNAUDITED_OPERATIONS.includes(operation.operationId as string)) {
        expect(operation['x-audit-action'], key).toBeUndefined();
      } else expect(operation['x-audit-action'], key).toMatch(/^[a-z_]+\.[a-z_]+$/);
    }
  });

  it('lets logout work with the cookie alone and clears it properly (M4)', () => {
    const logout = find('POST /auth/logout');
    expect(logout?.security).toEqual([{ OperatorBearer: [] }, { RefreshCookie: [] }]);
    expect(describe_('POST /auth/logout')).toContain('Max-Age=0');
    const refresh401 = (find('POST /auth/refresh')?.responses as JsonObject)['401'];
    expect(refs(refresh401)).toContain('Max-Age=0');
    expect(refs(refresh401)).toContain('__Secure-club_refresh=;');
  });

  it('always sends Retry-After with 429 (M6)', () => {
    const limited = (document.components.responses as JsonObject).RateLimited as JsonObject;
    expect((limited.headers as JsonObject)['Retry-After']).toMatchObject({ required: true });
    expect(describe_('POST /auth/change-password')).toContain('per operator and per session');
  });

  it('marks exactly me, change-password, logout and activity as allowed during a forced change (M7)', () => {
    const marked = operations
      .filter((entry) => entry.operation['x-allowed-while-password-change'] === true)
      .map((entry) => entry.key)
      .sort();
    expect(marked).toEqual([
      'GET /auth/activity',
      'GET /auth/me',
      'POST /auth/activity',
      'POST /auth/change-password',
      'POST /auth/logout',
    ]);
  });

  it('limits the Owner set to all branches and checks owners race-safely (M8)', () => {
    const text = describe_('PUT /operators/{operatorId}/assignments');
    expect(text).toContain('Owner set can only be assigned for all branches');
    expect(describe_('POST /operators/{operatorId}/disable')).toMatch(/row lock or serializable/);
  });

  it('refuses unknown references and unsafe removals in assignments (M9)', () => {
    const text = describe_('PUT /operators/{operatorId}/assignments');
    expect(text).toContain('never a server error');
    expect(text).toContain('assignment the call would remove');
    const request = document.components.schemas.ReplaceAssignmentsRequest as JsonObject;
    expect(refs(request)).toContain('"uniqueItems":true');
  });

  it('closes every request schema (M10)', () => {
    const names = Object.keys(document.components.schemas).filter((name) =>
      /(Request|Input)$/.test(name),
    );
    expect(names.length).toBeGreaterThan(15);
    for (const name of names) {
      expect(document.components.schemas[name], name).toMatchObject({
        additionalProperties: false,
      });
    }
    for (const { key, operation } of operations) {
      const body = refs((operation.requestBody as JsonObject | undefined)?.content);
      if (body === undefined) continue;
      const name = /schemas\/(\w+)"/.exec(body)?.[1] ?? '';
      expect(name, key).toMatch(/Request$/);
    }
  });

  it('allows only listed free-form objects and token names (M11)', () => {
    expect(findFreeFormObjects(document)).toEqual([]);
    const used = new Set<string>();
    findFreeFormObjects(document, FREE_FORM_ALLOW_LIST, used);
    expect([...used].sort()).toEqual([...FREE_FORM_ALLOW_LIST].sort());
    expect(FREE_FORM_ALLOW_LIST).toEqual(['AuditEntry.changes', 'EventEnvelope.data']);
    for (const name of [
      'token',
      'credential',
      'bearer',
      'authorization',
      'cookie',
      'signature',
      'Set-Cookie',
      'sessionToken',
    ]) {
      expect(looksSecret(name), name).toBe(true);
    }
    expect(
      SECRET_ALLOW_LIST.filter(
        (entry) => !/\.header\./.test(entry) && !/refreshToken/.test(entry),
      ).sort(),
    ).toEqual(
      [
        ...[
          'LoginResponse',
          'RefreshResponse',
          'MobileLoginResponse',
          'MobileRefreshResponse',
          'DeviceTokenResponse',
        ].flatMap((name) => [`${name}.accessToken`, `${name}.accessTokenExpiresAt`]),
        'CreatedSetupCode.setupCode',
      ].sort(),
    );
  });

  it('needs mobile.use for the mobile sign-in, after the credentials (M12)', () => {
    for (const key of ['POST /auth/mobile/login', 'POST /auth/mobile/refresh']) {
      expect(describe_(key), key).toContain('mobile.use');
    }
    expect((find('POST /auth/mobile/login')?.responses as JsonObject)['403']).toBeDefined();
    // After the removal, refresh is a dead token like any other (L-7).
    expect((find('POST /auth/mobile/refresh')?.responses as JsonObject)['403']).toBeUndefined();
    expect(describe_('POST /auth/mobile/refresh')).toContain('401 refresh_token_invalid');
    expect(describe_('POST /auth/mobile/login')).toContain('checked after the credentials');
  });

  it('documents the cookie hygiene and CSRF header exactly', () => {
    const parameters = document.components.parameters as JsonObject;
    expect(parameters.CsrfHeader).toMatchObject({
      name: 'X-Requested-With',
      schema: { enum: ['club-web'] },
    });
    expect(describe_('POST /auth/logout')).toContain('No Domain attribute');
    expect(describe_('POST /auth/refresh')).toContain('Origin');
  });

  it('keeps login passwords to a maximum length check (L4) and labels free of control characters (L6)', () => {
    const schemas = document.components.schemas;
    expect(schemas.LoginPassword).toMatchObject({ minLength: 1, maxLength: 128 });
    for (const name of ['LoginRequest', 'MobileLoginRequest']) {
      const properties = (schemas[name] as JsonObject).properties as JsonObject;
      expect(properties.deviceLabel).toMatchObject({
        pattern: expect.stringContaining('u202a') as string,
      });
    }
  });

  it('lets only an organization-level caller archive a branch (L9)', () => {
    expect(find('POST /branches/{branchId}/archive')).toMatchObject({
      'x-permission-scope': 'organization',
    });
  });

  it('refuses an unheld audit branch with 404 (L8)', () => {
    expect((find('GET /audit-log')?.responses as JsonObject)['404']).toBeDefined();
  });

  it('requires a reason to disable or enable (L12)', () => {
    const request = document.components.schemas.ChangeOperatorStatusRequest as JsonObject;
    expect(request.required).toContain('reason');
  });

  it('pages every list, derived from the response shape', () => {
    const resolve = (name: string) => document.components.schemas[name] as JsonObject | undefined;
    const lists = operations.filter(({ operation }) => {
      const ok = (operation.responses as JsonObject)['200'] as JsonObject | undefined;
      const name = /schemas\/(\w+)"/.exec(refs(ok?.content))?.[1];
      const properties = (name ? resolve(name)?.properties : undefined) as JsonObject | undefined;
      return properties !== undefined && 'items' in properties && 'page' in properties;
    });
    expect(lists.map((entry) => entry.key).sort()).toEqual([
      'GET /audit-log',
      'GET /auth/sessions',
      'GET /branches',
      'GET /branches/{branchId}/devices',
      'GET /branches/{branchId}/host-groups',
      'GET /branches/{branchId}/layouts',
      'GET /branches/{branchId}/setup-codes',
      'GET /branches/{branchId}/stations',
      'GET /customers',
      'GET /operators',
      'GET /operators/{operatorId}/sessions',
      'GET /permission-sets',
      'GET /permission-sets/{permissionSetId}/operators',
      'GET /permissions',
    ]);
    for (const { key, operation } of lists) {
      expect(refs(operation.parameters), key).toContain('/Cursor');
      expect(refs(operation.parameters), key).toContain('/Limit');
    }
  });
});

describe('final review rules', () => {
  it('keys the idempotency digest with a server secret and a concrete path (M-A)', () => {
    const info = (document.info as { description: string }).description;
    expect(info).toContain('HMAC-SHA-256');
    expect(info).toContain('concrete path including ids');
    expect(info).not.toMatch(/(?<!HMAC-)SHA-256 of/);
  });

  it('counts only failures and never lets the IP band refuse a correct login (M-B)', () => {
    const text = describe_('POST /auth/login');
    expect(text).toContain('Only failed attempts are counted');
    expect(text).toContain('only delays and never refuses a correct login');
    expect(text).toContain('Thresholds are configuration');
  });

  it('protects cookie-only logout like refresh (L-1)', () => {
    const text = describe_('POST /auth/logout');
    expect(text).toContain('X-Requested-With');
    expect(text).toContain('Origin');
    expect(text).toContain('different sessions');
    expect(text).toContain('already rotated');
    expect(JSON.stringify(find('POST /auth/logout')?.parameters)).toContain('CsrfHeaderOptional');
    expect((document.components.parameters as JsonObject).CsrfHeaderOptional).toMatchObject({
      name: 'X-Requested-With',
      required: false,
    });
  });

  it('has a typed data schema for every event (L-2)', () => {
    const schemas = document.components.schemas as Record<string, JsonObject>;
    const events = Object.keys(schemas).filter(
      (name) => name.endsWith('Event') && name !== 'KnownEvent',
    );
    expect(events).toHaveLength(EVENT_TYPES.length);
    for (const name of events) {
      const data = (schemas[name]?.properties as JsonObject).data as { $ref?: string };
      const target = data.$ref?.replace('#/components/schemas/', '') ?? '';
      expect(target, name).toMatch(/Data$/);
      expect(
        Object.keys((schemas[target]?.properties ?? {}) as JsonObject).length,
        name,
      ).toBeGreaterThan(0);
    }
  });

  it('keeps metrics internal only (L-3)', () => {
    expect(describe_('GET /metrics')).not.toMatch(/bearer/i);
    expect(describe_('GET /metrics')).toContain('internal listener');
  });

  it('applies the target rule to a rename (L-4)', () => {
    const text = describe_('PATCH /operators/{operatorId}');
    expect(text).toContain('target_outranks_caller');
    expect(text).toContain('owner_required');
  });

  it('refuses an expired temporary password on change-password and allows a reset of a disabled operator (L-5)', () => {
    expect(describe_('POST /auth/change-password')).toContain('temporary_password_expired');
    expect(describe_('POST /operators/{operatorId}/reset-password')).toContain(
      'disabled operator is allowed',
    );
  });

  it('runs the checks in the same transaction as the write (L-6)', () => {
    for (const key of [
      'POST /operators/{operatorId}/reset-password',
      'POST /operators/{operatorId}/disable',
      'POST /operators/{operatorId}/enable',
      'DELETE /operators/{operatorId}/sessions',
      'PUT /operators/{operatorId}/assignments',
      'PATCH /operators/{operatorId}',
    ]) {
      expect(describe_(key), key).toContain('same transaction as the write');
    }
  });

  it('splits normal refresh from reuse in the audit (code review)', () => {
    for (const key of ['POST /auth/refresh', 'POST /auth/mobile/refresh']) {
      expect(find(key)).toMatchObject({
        'x-audit-action': 'operator_session.refreshed',
        'x-audit-security-event': 'operator_session.refresh_reuse_detected',
      });
    }
  });

  it('knows the new problem codes', () => {
    const codes = (document.components.schemas.KnownProblemCode as JsonObject).enum as string[];
    for (const code of [
      'target_outranks_caller',
      'temporary_password_expired',
      'bad_request',
      'not_ready',
      'conflict',
      'idempotency_request_in_progress',
      'operation_in_progress',
      'reason_not_allowed',
      'operator_already_disabled',
      'operator_not_disabled',
      'branch_already_archived',
      'device_limit',
      'member_not_disabled',
    ]) {
      expect(codes).toContain(code);
    }
  });
});

describe('the secrets walker follows every construct', () => {
  const inner = { type: 'object', properties: { pin: { type: 'string' } } };
  const walkIn = (schema: JsonObject, extra: JsonObject = {}) =>
    findSecretProperties({
      paths: {},
      components: {
        responses: {
          R: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Out' } } } },
        },
        schemas: { Out: schema, Inner: inner },
      },
      ...extra,
    });
  const link = { $ref: '#/components/schemas/Inner' };

  it.each([
    ['anyOf', { anyOf: [link] }],
    ['not', { not: link }],
    ['if', { if: link }],
    ['then', { then: link }],
    ['else', { else: link }],
    ['contains', { type: 'array', contains: link }],
    ['patternProperties', { type: 'object', patternProperties: { '^x': link } }],
    ['prefixItems', { type: 'array', prefixItems: [link] }],
  ])('finds a secret behind %s', (_, schema) => {
    expect(walkIn(schema)).toEqual(['Inner.pin']);
  });

  it('checks the names of response headers', () => {
    const doc = (header: string): JsonObject => ({
      paths: {
        '/x': {
          get: {
            operationId: 'getX',
            responses: {
              200: { description: 'ok', headers: { [header]: { schema: { type: 'string' } } } },
            },
          },
        },
      },
      components: { schemas: {} },
    });
    expect(findSecretProperties(doc('X-Refresh-Token'))).toEqual(['getX.header.X-Refresh-Token']);
    expect(findSecretProperties(doc('X-Request-Id'))).toEqual([]);
    expect(findSecretProperties(doc('Set-Cookie'), ['getX.header.Set-Cookie'])).toEqual([]);
  });

  it('refuses an access token that is not allow-listed', () => {
    expect(walkIn({ type: 'object', properties: { accessToken: { type: 'string' } } })).toEqual([
      'Out.accessToken',
    ]);
  });

  it('labels and checks the top-level body of a response', () => {
    const doc = (schema: JsonObject): JsonObject => ({
      paths: {
        '/x': {
          get: {
            operationId: 'getX',
            responses: { 200: { description: 'ok', content: { 'application/json': { schema } } } },
          },
        },
      },
      components: { schemas: {} },
    });
    expect(findFreeFormObjects(doc({ type: 'object' }))).toEqual(['getX.body']);
    expect(
      findSecretProperties(doc({ type: 'object', properties: { pin: { type: 'string' } } })),
    ).toEqual(['getX.pin']);
    expect(findFreeFormObjects(doc({ type: 'string' }))).toEqual([]);
  });

  it.each([
    ['an empty schema', {}],
    ['only a description', { description: 'anything' }],
  ])('flags a property with %s', (_, property) => {
    const found = findFreeFormObjects({
      paths: {},
      components: {
        responses: {
          R: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Out' } } } },
        },
        schemas: { Out: { type: 'object', properties: { a: property } } },
      },
    });
    expect(found).toEqual(['Out.a']);
  });

  it.each(['oneOf', 'anyOf', 'allOf'])(
    'labels a member of %s so a free-form one is found',
    (word) => {
      const found = findFreeFormObjects({
        paths: {},
        components: {
          responses: {
            R: {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Out' } } },
            },
          },
          schemas: {
            Out: {
              type: 'object',
              properties: { a: { [word]: [{ type: 'object' }, { type: 'null' }] } },
            },
          },
        },
      });
      expect(found).toEqual(['Out.a']);
    },
  );

  it('accepts const, enum and composition as typed', () => {
    const found = findFreeFormObjects({
      paths: {},
      components: {
        responses: {
          R: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Out' } } } },
        },
        schemas: {
          Out: {
            type: 'object',
            properties: {
              a: { const: 'x' },
              b: { enum: ['y'] },
              c: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            },
          },
        },
      },
    });
    expect(found).toEqual([]);
  });

  it('finds a free-form object', () => {
    const free = (schema: JsonObject) =>
      findFreeFormObjects({
        paths: {},
        components: {
          responses: {
            R: {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Out' } } },
            },
          },
          schemas: { Out: schema },
        },
      });
    expect(free({ type: 'object', properties: { a: { type: 'object' } } })).toEqual(['Out.a']);
    expect(
      free({ type: 'object', properties: { a: { type: 'object', additionalProperties: true } } }),
    ).toEqual(['Out.a']);
    expect(free({ type: 'object' })).toEqual(['Out']);
    expect(free({ type: 'object', additionalProperties: { type: 'string' } })).toEqual([]);
    expect(free({ type: 'object', properties: { a: { type: 'string' } } })).toEqual([]);
    expect(
      free({ type: 'object', properties: { a: { type: 'array', items: { type: 'object' } } } }),
    ).toEqual(['Out.a[]']);
  });
});

describe('P1-37 additions', () => {
  const schemas = document.components.schemas as Record<string, JsonObject>;
  const pattern = (schemas.DisplayName as { pattern: string }).pattern;

  it('writes the name rule once: the schema pattern is the exported class', () => {
    expect(pattern).toBe(`^[^${NAME_FORBIDDEN_CLASS}]+$`);
  });

  it('refuses every default ignorable code point and the other invisible ones', () => {
    const ignorable = /\p{Default_Ignorable_Code_Point}/u;
    const missed: number[] = [];
    for (let code = 0; code <= 0x10ffff; code++) {
      const char = String.fromCodePoint(code);
      if (ignorable.test(char) && !NAME_FORBIDDEN_CHARACTERS.test(char)) missed.push(code);
    }
    expect(missed).toEqual([]);
    for (const char of ['\u200c', '\u200d', '\ufe0f', '\u2028', '\u2800']) {
      expect(new RegExp(pattern, 'u').test(`a${char}b`)).toBe(false);
    }
  });

  it.each(["Maria D'Souza", 'Jos\u00e9 Pe\u00f1a', '\u{1f3ae} Kiko', 'Jose\u0301'])(
    'accepts %s',
    (name) => {
      expect(new RegExp(pattern, 'u').test(name)).toBe(true);
    },
  );

  it.each(['POST /operators', 'POST /operators/{operatorId}/reset-password'])(
    '%s declares the 429 of a full hashing queue',
    (key) => {
      expect((find(key)?.responses as JsonObject)['429']).toEqual({
        $ref: '#/components/responses/RateLimited',
      });
    },
  );

  it.each([
    'PATCH /permission-sets/{permissionSetId}',
    'DELETE /permission-sets/{permissionSetId}',
  ])('%s takes an optional Idempotency-Key', (key) => {
    expect(JSON.stringify(find(key)?.parameters)).toContain('/OptionalIdempotencyKey');
    expect((find(key)?.responses as JsonObject)['422']).toBeDefined();
  });

  it('keeps the new response fields optional for older servers', () => {
    const required = (name: string) => (schemas[name] as { required: string[] }).required;
    expect(required('Operator')).not.toContain('callerAccess');
    expect(required('Operator')).not.toContain('mustChangeExpired');
    expect(required('PermissionSet')).not.toContain('callerAccess');
  });
});

describe('PermissionSet.operatorCount (P1-37)', () => {
  const set = (document.components.schemas as Record<string, JsonObject>).PermissionSet as {
    required: string[];
    properties: Record<string, { type: string; minimum: number; description: string }>;
  };

  it('is an optional count that is never negative', () => {
    expect(set.required).not.toContain('operatorCount');
    expect(set.properties.operatorCount).toMatchObject({ type: 'integer', minimum: 0 });
  });

  it('says who may see it: the permission of the route that names the operators', () => {
    const route = find('GET /permission-sets/{permissionSetId}/operators');
    expect(route?.['x-required-permission']).toBe('operators.view');
    expect(set.properties.operatorCount?.description).toContain('holds operators.view');
  });
});

describe('web idle sign-out (ADR 0021)', () => {
  const schema = (name: string) => document.components.schemas[name] as JsonObject;
  const property = (name: string, field: string) =>
    (schema(name).properties as JsonObject)[field] as JsonObject;

  it.each(['Organization', 'UpdateOrganizationRequest'])('%s bounds the limit', (name) => {
    expect(property(name, 'webIdleSignOutMinutes')).toMatchObject({
      type: 'integer',
      minimum: WEB_IDLE_SIGN_OUT.minMinutes,
      maximum: WEB_IDLE_SIGN_OUT.maxMinutes,
    });
  });

  it('keeps the new response fields optional for an older server', () => {
    expect(schema('Organization').required).not.toContain('webIdleSignOutMinutes');
    expect(schema('Organization').required).not.toContain('callerAccess');
    expect(schema('PermissionDefinition').required).toEqual(['key', 'area']);
    expect(schema('IdleSignOut').required).toEqual(['applies', 'timeoutSeconds']);
  });

  it('has one operation that records activity, and one that only reads', () => {
    for (const key of ['GET /auth/activity', 'POST /auth/activity']) {
      expect(find(key)).toMatchObject({
        'x-any-operator': true,
        'x-allowed-while-password-change': true,
      });
      expect(find(key)?.requestBody).toBeUndefined();
    }
  });

  it('leaves only the listed operation without an audit entry', () => {
    const silent = operations
      .filter(({ method, operation }) => method !== 'get' && !operation['x-audit-action'])
      .map(({ operation }) => operation.operationId);
    expect(silent).toEqual(UNAUDITED_OPERATIONS);
  });

  it('names an owner-only key that is in the catalogue', () => {
    expect(OWNER_ONLY_PERMISSION_KEYS).toEqual(['operators.idle_signout_exempt']);
    for (const key of OWNER_ONLY_PERMISSION_KEYS) expect(PERMISSION_KEYS).toContain(key);
  });

  it('promises a session cookie on web sign-in and refresh', () => {
    for (const key of ['POST /auth/login', 'POST /auth/refresh']) {
      const ok = (find(key)?.responses as JsonObject)['200'] as JsonObject;
      const cookie = JSON.stringify((ok.headers as JsonObject)['Set-Cookie']);
      expect(cookie).toContain('session cookie');
      expect(cookie).not.toContain('Max-Age=<');
    }
  });
});
