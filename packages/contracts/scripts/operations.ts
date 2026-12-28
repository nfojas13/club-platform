// Security checks on the operations of the merged document. loadContract runs them, so a contract
// that breaks one cannot be generated.
import type { Json, JsonObject } from './sources.ts';

const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

/** How an operation says who may call it. Exactly one of these. */
export const ACCESS_KEYS = [
  'x-public',
  'x-any-operator',
  'x-required-permission',
  'x-device',
] as const;
/** The scheme of the device audience. Operator operations never use it, device ones only it. */
export const DEVICE_SCHEME = 'DeviceBearer';
export const PERMISSION_SCOPES = ['organization', 'branch-filtered'];

/**
 * Response properties that may carry a secret. The one deliberate exception: the mobile apps get their
 * refresh token in the body, as ADR 0007 says (web gets a cookie). Each entry must still be needed.
 */
export const SECRET_ALLOW_LIST = [
  ...['LoginResponse', 'RefreshResponse', 'MobileLoginResponse', 'MobileRefreshResponse'].flatMap(
    (name) => [`${name}.accessToken`, `${name}.accessTokenExpiresAt`],
  ),
  'MobileLoginResponse.refreshToken',
  'MobileLoginResponse.refreshTokenExpiresAt',
  'MobileRefreshResponse.refreshToken',
  'MobileRefreshResponse.refreshTokenExpiresAt',
  // The web refresh token is the cookie that these responses set or clear (never a body field).
  'loginOperator.header.Set-Cookie',
  'refreshOperatorSession.header.Set-Cookie',
  'logoutOperator.header.Set-Cookie',
  // The token of a PC, kept in memory only (ADR 0023).
  'DeviceTokenResponse.accessToken',
  'DeviceTokenResponse.accessTokenExpiresAt',
  // Shown once, when it is made: it has to be put into the PC image (P2-06).
  'CreatedSetupCode.setupCode',
];

/**
 * Mutating operations that write no audit entry, by operationId, so they have no x-audit-action.
 * recordOperatorActivity only moves the activity time of the caller's own session, once a minute
 * per person (ADR 0021). createDeviceToken is asked by every PC every few minutes and changes no
 * row (ADR 0027). Each entry must still be needed.
 */
export const UNAUDITED_OPERATIONS = ['recordOperatorActivity', 'createDeviceToken'];

/**
 * Objects without declared properties cannot be checked for secrets, so they are refused in responses
 * and events unless listed here. Both hold data that the server builds from allow-listed fields.
 */
export const FREE_FORM_ALLOW_LIST = ['AuditEntry.changes', 'EventEnvelope.data'];

/** Substrings of a lower-case name without separators, and whole words, that mark a secret. */
const SECRET_PARTS = [
  'password',
  'passwd',
  'secret',
  'hash',
  'apikey',
  'privatekey',
  'refresh',
  'token',
  'credential',
  'bearer',
  'authorization',
  'cookie',
  'signature',
  'setupcode',
  'setupkey',
  'staffcode',
  'recoverycode',
];
const SECRET_WORDS = ['pin', 'otp', 'totp', 'salt', 'passcode'];

const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

export function looksSecret(name: string): boolean {
  const flat = words(name).join('');
  return (
    SECRET_PARTS.some((part) => flat.includes(part)) ||
    words(name).some((w) => SECRET_WORDS.includes(w))
  );
}

export function checkOperations(document: JsonObject): void {
  const paths = isObject(document.paths) ? document.paths : {};
  const schemas = (document.components as JsonObject).schemas as JsonObject;
  const permissions = isObject(schemas.PermissionKey) ? schemas.PermissionKey.enum : undefined;
  const ids = new Set<string>();

  for (const [path, item] of Object.entries(paths)) {
    if (!isObject(item)) continue;
    for (const [method, operation] of Object.entries(item)) {
      if (!METHODS.includes(method)) continue;
      const where = `${method.toUpperCase()} ${path}`;
      const refuse = (problem: string) => {
        throw new Error(`${where}: ${problem}`);
      };
      if (!isObject(operation)) return refuse('is not an object.');
      const id = operation.operationId;
      if (typeof id !== 'string') refuse('needs an operationId.');
      if (ids.has(id as string)) refuse(`operationId ${JSON.stringify(id)} is used twice.`);
      ids.add(id as string);

      const declared = ACCESS_KEYS.filter((key) => key in operation);
      if (declared.length !== 1) {
        refuse(
          `must declare exactly one of ${ACCESS_KEYS.join(', ')}; it declares ${declared.length}.`,
        );
      }
      const security = operation.security ?? document.security;
      const noSecurity = Array.isArray(security) && security.length === 0;
      if (operation['x-public'] !== undefined) {
        if (operation['x-public'] !== true) refuse('x-public must be true.');
        if (operation.security === undefined || !noSecurity) {
          refuse('a public operation must set "security": [].');
        }
      } else {
        if (noSecurity || security === undefined) refuse('needs a security scheme.');
        if (operation['x-any-operator'] !== undefined && operation['x-any-operator'] !== true) {
          refuse('x-any-operator must be true.');
        }
        const responses = isObject(operation.responses) ? operation.responses : {};
        if (!('401' in responses)) refuse('must declare its 401 response.');
        if (!('403' in responses)) refuse('must declare its 403 response.');
      }
      if ('x-device' in operation) {
        if (operation['x-device'] !== true) refuse('x-device must be true.');
        if (JSON.stringify(security) !== JSON.stringify([{ [DEVICE_SCHEME]: [] }])) {
          refuse(`a device operation must set "security": [{ "${DEVICE_SCHEME}": [] }].`);
        }
      } else if (JSON.stringify(security ?? []).includes(`"${DEVICE_SCHEME}"`)) {
        refuse(`only a device operation (x-device) may accept ${DEVICE_SCHEME}.`);
      }
      if ('x-required-permission' in operation) {
        const permission = operation['x-required-permission'];
        if (!Array.isArray(permissions) || !permissions.includes(permission)) {
          refuse(`${JSON.stringify(permission)} is not a PermissionKey.`);
        }
        if (!PERMISSION_SCOPES.includes(operation['x-permission-scope'] as string)) {
          refuse(`x-permission-scope must be one of ${PERMISSION_SCOPES.join(', ')}.`);
        }
      } else if ('x-permission-scope' in operation) {
        refuse('x-permission-scope belongs only with x-required-permission.');
      }
      if (UNAUDITED_OPERATIONS.includes(id as string)) {
        if ('x-audit-action' in operation)
          refuse('is listed as unaudited but names an audit action.');
      } else if (!['get', 'head', 'options'].includes(method)) {
        const action = operation['x-audit-action'];
        if (typeof action !== 'string' || !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(action)) {
          refuse('a mutating operation needs x-audit-action, for example operator.disabled.');
        }
      }
      if ('x-allowed-while-password-change' in operation) {
        const operator = !('x-public' in operation) && !('x-device' in operation);
        if (operation['x-allowed-while-password-change'] !== true || !operator) {
          refuse('x-allowed-while-password-change must be true, on a signed-in operation only.');
        }
      }
      if ('x-internal-only' in operation && operation['x-public'] !== true) {
        refuse('x-internal-only belongs with x-public.');
      }
      if (!isObject(operation.responses) || !('default' in operation.responses)) {
        refuse('must declare the default Problem response.');
      }
    }
  }
}

interface Scan {
  secrets: Set<string>;
  freeForm: Set<string>;
}

/** Every response and event schema, followed through every construct that can hold a property. */
function scan(document: JsonObject): Scan {
  const result: Scan = { secrets: new Set(), freeForm: new Set() };
  const visited = new Set<string>();
  const components = document.components as JsonObject;
  const schemas = components.schemas as JsonObject;

  const lookup = (reference: string): { name: string; value: Json } | undefined => {
    const [, kind, name] = /^#\/components\/(schemas|responses)\/(\w+)$/.exec(reference) ?? [];
    const group = kind ? (components[kind] as JsonObject | undefined) : undefined;
    const value = group && name ? group[name] : undefined;
    return name && value !== undefined ? { name, value } : undefined;
  };

  const isFreeForm = (node: JsonObject) =>
    [node.type].flat().includes('object') &&
    !isObject(node.properties) &&
    !isObject(node.patternProperties) &&
    !node.allOf &&
    !node.oneOf &&
    !node.anyOf &&
    (node.additionalProperties === undefined ||
      node.additionalProperties === true ||
      (isObject(node.additionalProperties) && Object.keys(node.additionalProperties).length === 0));

  /** A schema that says nothing about its type: {} or only a description. */
  const isUntyped = (node: JsonObject) =>
    ![
      'type',
      'const',
      'enum',
      'properties',
      'patternProperties',
      'items',
      'prefixItems',
      'allOf',
      'oneOf',
      'anyOf',
      'not',
      'if',
    ].some((key) => key in node);

  const walk = (node: Json | undefined, owner: string, label?: string): void => {
    if (!isObject(node)) return;
    if (typeof node.$ref === 'string') {
      const target = lookup(node.$ref);
      if (!target || visited.has(node.$ref)) return;
      visited.add(node.$ref);
      const isSchema = node.$ref.includes('/schemas/');
      walk(target.value, isSchema ? target.name : owner, isSchema ? target.name : undefined);
      return;
    }
    if (label && (isFreeForm(node) || isUntyped(node))) result.freeForm.add(label);
    const secret = (name: string, property: Json | undefined, key: string) => {
      const flag = isObject(property) && property.type === 'boolean';
      if (looksSecret(name) && !flag) result.secrets.add(key);
    };
    for (const group of ['properties', 'patternProperties']) {
      const properties = node[group];
      if (!isObject(properties)) continue;
      for (const [name, property] of Object.entries(properties)) {
        // A pattern is not a name, so it is checked as text and its value is followed.
        secret(name, property, `${owner}.${name}`);
        walk(property, owner, `${owner}.${name}`);
      }
    }
    for (const key of [
      'items',
      'additionalProperties',
      'schema',
      'not',
      'if',
      'then',
      'else',
      'contains',
    ]) {
      walk(node[key], owner, label ? `${label}[]` : undefined);
    }
    for (const key of ['allOf', 'oneOf', 'anyOf', 'prefixItems']) {
      const parts = node[key];
      if (Array.isArray(parts)) parts.forEach((part) => walk(part, owner, label));
    }
    if (isObject(node.content)) {
      for (const media of Object.values(node.content)) {
        walk(isObject(media) ? media.schema : undefined, owner, `${owner}.body`);
      }
    }
    if (isObject(node.headers)) {
      for (const [name, header] of Object.entries(node.headers)) {
        secret(name, undefined, `${owner}.header.${name}`);
        walk(header, owner);
      }
    }
  };

  const paths = isObject(document.paths) ? document.paths : {};
  for (const item of Object.values(paths)) {
    if (!isObject(item)) continue;
    for (const [method, operation] of Object.entries(item)) {
      if (!METHODS.includes(method) || !isObject(operation) || !isObject(operation.responses)) {
        continue;
      }
      for (const response of Object.values(operation.responses)) {
        walk(response, JSON.stringify(operation.operationId).replaceAll('"', ''));
      }
    }
  }
  for (const response of Object.values(
    isObject(components.responses) ? components.responses : {},
  )) {
    walk(response, 'components.responses');
  }
  // Events travel to every subscribed manager, so they are responses too.
  for (const [name, schema] of Object.entries(schemas)) {
    if (name.endsWith('Event') || name === 'EventEnvelope') walk(schema, name);
  }
  return result;
}

const filter = (found: Set<string>, allowList: readonly string[], used: Set<string>) =>
  [...found]
    .filter((key) => {
      if (!allowList.includes(key)) return true;
      used.add(key);
      return false;
    })
    .sort();

/** `Owner.property` of every response property or header that looks like a secret and is not allowed. */
export function findSecretProperties(
  document: JsonObject,
  allowList: readonly string[] = SECRET_ALLOW_LIST,
  used: Set<string> = new Set(),
): string[] {
  return filter(scan(document).secrets, allowList, used);
}

/** Response and event objects without declared properties that are not allowed. */
export function findFreeFormObjects(
  document: JsonObject,
  allowList: readonly string[] = FREE_FORM_ALLOW_LIST,
  used: Set<string> = new Set(),
): string[] {
  return filter(scan(document).freeForm, allowList, used);
}

export function checkResponseSecrets(document: JsonObject): void {
  const found = findSecretProperties(document);
  if (found.length > 0) {
    throw new Error(
      `Response schemas must not carry secrets, but these look like one: ${found.join(', ')}. ` +
        'Passwords, PINs, hashes and refresh tokens never leave the server (web uses a cookie).',
    );
  }
  const free = findFreeFormObjects(document);
  if (free.length > 0) {
    throw new Error(
      `Responses and events need declared properties so they can be checked for secrets: ${free.join(', ')}.`,
    );
  }
}
