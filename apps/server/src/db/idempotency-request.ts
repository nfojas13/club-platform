import { createHmac, timingSafeEqual } from 'node:crypto';
import { ProblemCodes, ProblemException } from '../common/errors/problem.js';
import type { Secret } from '../common/secret.js';

/**
 * The pure parts of idempotency: the key header, the scope, the request hash and the check of
 * what may be stored. No database here. How the pieces fit together: `idempotency.ts`.
 */

export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';
const MAX_SCOPE_LENGTH = 512;
const MIN_HMAC_KEY_BYTES = 32;
const MAX_DEPTH = 32;
const KEY_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const METHODS: readonly string[] = ['POST', 'PUT', 'PATCH', 'DELETE'];
/** `/api/v1/operators/:id`: no query, no trailing slash, no empty segment. */
const TEMPLATE =
  /^\/([A-Za-z0-9_.-]+|:[A-Za-z][A-Za-z0-9]*)(\/([A-Za-z0-9_.-]+|:[A-Za-z][A-Za-z0-9]*))*$/;

export const IdempotencyCodes = {
  missing: 'idempotency_key_missing',
  reused: 'idempotency_key_reused',
  inProgress: ProblemCodes.idempotencyRequestInProgress,
} as const;

/** Throws 400 idempotency_key_missing, or 400 bad_request when the header is not a lower-case UUID. */
export function parseIdempotencyKey(header: unknown): string {
  if (header === undefined || header === null || header === '') {
    throw new ProblemException(
      400,
      IdempotencyCodes.missing,
      'The Idempotency-Key header is required.',
    );
  }
  if (typeof header !== 'string' || !KEY_PATTERN.test(header)) {
    throw new ProblemException(
      400,
      ProblemCodes.badRequest,
      'The Idempotency-Key header must be a lower-case UUID.',
    );
  }
  return header;
}

export const isValidIdempotencyKey = (key: string): boolean => KEY_PATTERN.test(key);

export interface IdempotencyActor {
  /** For example 'operator' or 'device'. From the verified principal only, never from the request. */
  readonly type: string;
  readonly id: string;
}

/** Only `idempotencyScope` adds to this set. A forged object (Object.create, new) is not in it. */
const issued = new WeakSet<object>();
const ISSUE = Symbol('issue');

/**
 * Who, which operation. Only `idempotencyScope` makes one, and `withIdempotency` and
 * `computeRequestHash` accept only instances that it issued (membership of a module-private
 * WeakSet, not `instanceof`). The instance is frozen.
 */
export class IdempotencyScope {
  private constructor(readonly value: string) {}

  /** @internal The token is private to this module, so no other code can call this. */
  static issue(token: symbol, value: string): IdempotencyScope {
    if (token !== ISSUE) throw new TypeError('Invalid idempotency scope');
    const scope = Object.freeze(new IdempotencyScope(value));
    issued.add(scope);
    return scope;
  }

  toString(): string {
    return this.value;
  }
}

export const isIssuedScope = (scope: unknown): scope is IdempotencyScope =>
  typeof scope === 'object' && scope !== null && issued.has(scope);

/**
 * `operator:<id>:POST:/api/v1/operators/<id>`. Built from the matched route TEMPLATE
 * (`/api/v1/operators/:id`) and the resolved, validated params, never from `req.url`: `/x`, `/x/`,
 * `/X` and `/x?a=1` all match one route and so give one scope. Pass param values as the DTO
 * validation normalised them (for example a lower-case UUID).
 */
export function idempotencyScope(input: {
  actor: IdempotencyActor;
  method: string;
  routeTemplate: string;
  params?: Readonly<Record<string, string>>;
}): IdempotencyScope {
  const { actor, routeTemplate } = input;
  const params = input.params ?? {};
  const method = input.method.toUpperCase();
  if (!METHODS.includes(method))
    throw new TypeError('Idempotency needs POST, PUT, PATCH or DELETE');
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(actor.type) || !/^[A-Za-z0-9_-]{1,64}$/.test(actor.id)) {
    throw new TypeError('Invalid idempotency actor');
  }
  if (!TEMPLATE.test(routeTemplate)) throw new TypeError('Invalid route template');
  const used = new Set<string>();
  const path = routeTemplate
    .split('/')
    .map((segment) => {
      if (!segment.startsWith(':')) return segment;
      const name = segment.slice(1);
      const value = params[name];
      if (typeof value !== 'string' || !/^[A-Za-z0-9_.@-]{1,128}$/.test(value)) {
        throw new ProblemException(400, ProblemCodes.badRequest, 'A path parameter is not valid.');
      }
      used.add(name);
      return value;
    })
    .join('/');
  if (Object.keys(params).some((name) => !used.has(name))) {
    throw new TypeError('A route parameter is not part of the route template');
  }
  const scope = `${actor.type}:${actor.id}:${method}:${path}`;
  if (scope.length > MAX_SCOPE_LENGTH) throw new TypeError('Idempotency scope too long');
  return IdempotencyScope.issue(ISSUE, scope);
}

const unhashable = () =>
  new ProblemException(
    400,
    ProblemCodes.badRequest,
    'The request contains a value that cannot be processed.',
  );

/**
 * JSON with object keys sorted (by UTF-16 code unit) at every depth. Array order is kept. A key
 * whose value is `undefined` counts as absent, as in JSON; `undefined` in an array is `null`. NaN,
 * Infinity, integers beyond +-(2^53-1), BigInt, functions, symbols and class instances are refused
 * with a 400, because JSON would silently turn them into something else and two different requests
 * could then get one hash. A parsed JSON body never holds any of these.
 */
export function canonicalJson(value: unknown): string {
  return canon(value, 0);
}

function canon(v: unknown, depth: number): string {
  if (depth > MAX_DEPTH) throw unhashable();
  if (v === null || v === undefined) return 'null';
  switch (typeof v) {
    case 'string':
    case 'boolean':
      return JSON.stringify(v);
    case 'number':
      if (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))) {
        throw unhashable();
      }
      return JSON.stringify(v);
    case 'object': {
      if (Array.isArray(v)) return `[${v.map((x) => canon(x, depth + 1)).join(',')}]`;
      const proto: unknown = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw unhashable();
      const entries = Object.entries(v).filter(([, x]) => x !== undefined);
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canon(x, depth + 1)}`).join(',')}}`;
    }
    default:
      throw unhashable();
  }
}

/**
 * HMAC-SHA-256 (hex) over the scope, the canonical query and the canonical parsed body. Everything
 * that changes the result of the operation (branch, device context) must be in the scope, the
 * query or the body. The key is a server secret of at least 32 bytes.
 */
export function computeRequestHash(
  hmacKey: Uint8Array,
  request: { scope: IdempotencyScope; query?: unknown; body?: unknown },
): string {
  if (hmacKey.length < MIN_HMAC_KEY_BYTES) throw new TypeError('Idempotency HMAC key too short');
  if (!isIssuedScope(request.scope)) throw new TypeError('Invalid idempotency scope');
  // A JSON array, so that no value can run into the next one.
  const data = JSON.stringify([
    request.scope.value,
    canonicalJson(request.query),
    canonicalJson(request.body),
  ]);
  return createHmac('sha256', hmacKey).update(data).digest('hex');
}

/**
 * Holds the HMAC key (from `IDEMPOTENCY_HMAC_KEY`). Rotation plan, not built yet: add
 * `IDEMPOTENCY_HMAC_KEY_PREVIOUS`; a replay check that does not match the current key's hash tries
 * the previous key's hash before answering 422; new rows always use the current key; after 24 hours
 * (the retention) the previous key can be removed.
 */
export class IdempotencyHasher {
  readonly #key: Buffer | undefined;

  constructor(key: Buffer | undefined) {
    this.#key = key;
  }

  static fromConfig(secret: Secret | undefined): IdempotencyHasher {
    return new IdempotencyHasher(
      secret === undefined ? undefined : Buffer.from(secret.reveal(), 'base64'),
    );
  }

  hash(request: { scope: IdempotencyScope; query?: unknown; body?: unknown }): string {
    if (this.#key === undefined) throw new Error('IDEMPOTENCY_HMAC_KEY is not configured');
    return computeRequestHash(this.#key, request);
  }
}

export const sameHash = (a: string, b: string): boolean =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// ---------------------------------------------------------------------------------------------
// What may be stored
// ---------------------------------------------------------------------------------------------

export type StoreRefusal = 'secret_key' | 'secret_value' | 'not_storable';

/** Words of a key, as `club_audit_changes_ok_3` splits them: `passwordHash` -> password, hash. */
export function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z]+/g, ' ')
    .trim()
    .split(' ')
    .filter((w) => w !== '');
}

/** Long, distinctive nouns: a key that contains one anywhere (letters only) is refused. */
const SECRET_PARTS =
  /(password|passwd|passphrase|passcode|secret|credential|authorization|bearer|privatekey|apikey|accesskey|signingkey|sessionkey|sessionid|cardnumber|accountnumber|walletnumber|gcashnumber|recoverycode|verificationcode|otpcode|totpseed|hmac)/g;
/** Short or common words: refused only as a whole word, so `footprint` and `hashtag` pass. */
const SECRET_WORDS: ReadonlySet<string> = new Set([
  'hash',
  'hashes',
  'token',
  'tokens',
  'pin',
  'pincode',
  'otp',
  'jwt',
  'cvv',
  'cvc',
  'pwd',
  'pw',
  'pass',
  'pan',
  'iban',
  'email',
  'phone',
  'mobile',
  'msisdn',
  'signature',
  'cookie',
  'cookies',
]);
/** Refused only when they are the whole key (`wallet`), not in `walletId`. */
const SECRET_SOLE_WORDS: ReadonlySet<string> = new Set(['account', 'wallet']);
/** A refused key with one of these last words holds only a flag, a number, null or a timestamp. */
const FLAG_LAST_WORDS: ReadonlySet<string> = new Set([
  'failures',
  'count',
  'at',
  'by',
  'changed',
  'required',
  'enabled',
  'verified',
]);
/** `authorizationStatus`, `tokenType`: a status of a credential is not the credential. */
const STATUS_LAST_WORDS: ReadonlySet<string> = new Set(['status', 'state', 'type']);
const STATUS_OK_NOUNS: ReadonlySet<string> = new Set([
  'authorization',
  'token',
  'tokens',
  'hash',
  'hashes',
]);
const STATUS_VALUE = /^[A-Za-z_-]{1,32}$/;

type KeyClass = 'plain' | 'refused' | 'flag' | 'status';

/**
 * 'plain': no secret word. 'refused': names a secret. 'flag': names a secret but ends in a flag
 * word (count, at, by, ...), so only a boolean, number, null or timestamp may follow. 'status':
 * authorization, token or hash with a last word of status, state or type, so only a short
 * enum-like string may follow.
 */
export function classifyKey(key: string): KeyClass {
  const words = keyWords(key);
  const joined = words.join('');
  if (joined === 'mustchangepassword') return 'flag';
  const triggers = [
    ...[...joined.matchAll(SECRET_PARTS)].map((m) => m[0]),
    ...words.filter((w) => SECRET_WORDS.has(w)),
    ...(words.length === 1 && SECRET_SOLE_WORDS.has(words[0] ?? '') ? words : []),
  ];
  if (triggers.length === 0) return 'plain';
  const last = words[words.length - 1] ?? '';
  if (FLAG_LAST_WORDS.has(last)) return 'flag';
  if (
    STATUS_LAST_WORDS.has(last) &&
    words.length > 1 &&
    triggers.every((t) => STATUS_OK_NOUNS.has(t))
  ) {
    return 'status';
  }
  return 'refused';
}

export const keyNamesSecret = (key: string): boolean => classifyKey(key) !== 'plain';

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?)?$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** A string that looks like a credential, whatever its key. */
export function valueLooksSecret(raw: string): boolean {
  const v = raw.trim();
  return (
    /^\$argon2/.test(v) ||
    /^[0-9a-fA-F]{32,}$/.test(v) ||
    /^bearer\s/i.test(v) ||
    /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./.test(v) ||
    (/^[A-Za-z0-9+/_-]{40,}={0,2}$/.test(v) && /[0-9]/.test(v) && /[A-Za-z]/.test(v))
  );
}

/**
 * Why a response body must not be stored, or undefined when it may. Looks at every key and string
 * at every depth: secret-looking key names (see `keyNamesSecret`), credential-shaped values, and
 * strings that jsonb cannot hold (a real NUL character, a lone surrogate).
 *
 * `userText` names top-level fields that hold text a person typed and that is stored in the clear
 * anyway, such as a branch name: it may look like anything, so the credential-shape check is
 * skipped for those values only. Never name a field that could hold a secret.
 */
/** The only fields that may be named as user-typed text. Widen it on purpose, never for a secret. */
export type UserTextField = 'name' | 'displayName' | 'username';

export function refuseToStore(
  body: unknown,
  userText: readonly UserTextField[] = [],
): StoreRefusal | undefined {
  return scan(userText.length === 0 ? body : withoutUserText(body, userText), 'plain', 0);
}

/** Blanks the named top-level strings that jsonb can hold; anything else is scanned as it is. */
function withoutUserText(body: unknown, userText: readonly string[]): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body;
  return Object.fromEntries(
    Object.entries(body).map(([k, v]) => [
      k,
      userText.includes(k) &&
      typeof v === 'string' &&
      !v.includes('\u0000') &&
      !LONE_SURROGATE.test(v)
        ? ''
        : v,
    ]),
  );
}

function scan(v: unknown, mode: KeyClass, depth: number): StoreRefusal | undefined {
  if (depth > MAX_DEPTH) return 'not_storable';
  if (typeof v === 'string') {
    if (v.includes('\u0000') || LONE_SURROGATE.test(v)) return 'not_storable';
    if (valueLooksSecret(v)) return 'secret_value';
    if (mode === 'flag' && !TIMESTAMP.test(v.trim())) return 'secret_value';
    if (mode === 'status' && !STATUS_VALUE.test(v)) return 'secret_value';
    return undefined;
  }
  if (typeof v !== 'object' || v === null) {
    return typeof v === 'bigint' || typeof v === 'function' || typeof v === 'symbol'
      ? 'not_storable'
      : undefined;
  }
  if (Array.isArray(v)) {
    for (const x of v) {
      const r = scan(x, mode, depth + 1);
      if (r !== undefined) return r;
    }
    return undefined;
  }
  for (const [k, x] of Object.entries(v)) {
    if (k.includes('\u0000') || LONE_SURROGATE.test(k)) return 'not_storable';
    const cls = classifyKey(k);
    if (cls === 'refused') return 'secret_key';
    // A flag restriction is the strictest and is never loosened below it.
    const next: KeyClass =
      mode === 'flag' || cls === 'flag' ? 'flag' : cls === 'status' ? 'status' : mode;
    const r = scan(x, next, depth + 1);
    if (r !== undefined) return r;
  }
  return undefined;
}
