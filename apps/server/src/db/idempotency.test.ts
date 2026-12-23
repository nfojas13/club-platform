import { describe, expect, it } from 'vitest';
import { ProblemException } from '../common/errors/problem.js';
import {
  IdempotencyHasher,
  IdempotencyScope,
  canonicalJson,
  computeRequestHash,
  idempotencyScope,
  keyNamesSecret,
  parseIdempotencyKey,
  refuseToStore,
  withIdempotency,
  purgeIdempotencyKeys,
  type Database,
} from './index.js';

const KEY = '0b9f7c1e-3a5d-4f6b-8c2e-1d4a6b8c0e2f';
const hmacKey = new Uint8Array(32).fill(7);
const actor = { type: 'operator', id: 'abc-1' };
const scopeOf = (path = '/api/v1/things', params: Record<string, string> = {}, a = actor) =>
  idempotencyScope({ actor: a, method: 'POST', routeTemplate: path, params });

const problemOf = (fn: () => unknown): ProblemException => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ProblemException);
    return err as ProblemException;
  }
  throw new Error('expected a ProblemException');
};

describe('parseIdempotencyKey', () => {
  it('accepts a lower-case UUID', () => expect(parseIdempotencyKey(KEY)).toBe(KEY));
  it.each([undefined, null, ''])('refuses %j as missing (400)', (value) => {
    const p = problemOf(() => parseIdempotencyKey(value));
    expect(p.getStatus()).toBe(400);
    expect(p.code).toBe('idempotency_key_missing');
  });
  it.each([KEY.toUpperCase(), 'abc', `${KEY}, ${KEY}`, ['a', 'b'], 5])(
    'refuses %j as malformed (400)',
    (value) => {
      expect(problemOf(() => parseIdempotencyKey(value)).getStatus()).toBe(400);
    },
  );
});

describe('idempotencyScope', () => {
  it('is built from the route template and the resolved params', () => {
    expect(scopeOf('/api/v1/operators/:id', { id: 'abc' }).value).toBe(
      'operator:abc-1:POST:/api/v1/operators/abc',
    );
  });
  it('gives one scope however the URL was written (the matched route is what counts)', () => {
    // Express matches /x, /x/, /X and /x?a=1 to one route; the template and params are the same.
    const same = [scopeOf('/api/v1/x'), scopeOf('/api/v1/x'), scopeOf('/api/v1/x')];
    expect(new Set(same.map((s) => s.value)).size).toBe(1);
  });
  it.each(['/x/', '/x?a=1', '/x//y', 'x', '', '/x y', '/:'])(
    'refuses the raw or malformed template %j',
    (template) => {
      expect(() => scopeOf(template)).toThrowError(TypeError);
    },
  );
  it('refuses a missing, extra or odd path parameter', () => {
    expect(problemOf(() => scopeOf('/a/:id', {})).getStatus()).toBe(400);
    expect(problemOf(() => scopeOf('/a/:id', { id: 'a/b' })).getStatus()).toBe(400);
    expect(() => scopeOf('/a', { id: 'x' })).toThrowError(TypeError);
  });
  it('accepts only POST, PUT, PATCH and DELETE', () => {
    for (const m of ['post', 'PUT', 'Patch', 'DELETE']) {
      expect(() => idempotencyScope({ actor, method: m, routeTemplate: '/a' })).not.toThrow();
    }
    for (const m of ['GET', 'HEAD', 'OPTIONS', 'TRACE', 'FOO', '']) {
      expect(() => idempotencyScope({ actor, method: m, routeTemplate: '/a' })).toThrowError(
        TypeError,
      );
    }
  });
  it('differs per actor, method and route', () => {
    const a = scopeOf('/p').value;
    expect(scopeOf('/p', {}, { type: 'operator', id: 'b' }).value).not.toBe(a);
    expect(scopeOf('/q').value).not.toBe(a);
    expect(idempotencyScope({ actor, method: 'PUT', routeTemplate: '/p' }).value).not.toBe(a);
  });
  it('refuses odd actors and an over-long scope', () => {
    expect(() => scopeOf('/p', {}, { type: 'Op:', id: 'a' })).toThrowError(TypeError);
    expect(() => scopeOf('/p', {}, { type: 'operator', id: 'a:b' })).toThrowError(TypeError);
    expect(() =>
      scopeOf('/' + Array.from({ length: 12 }, () => 'x'.repeat(50)).join('/')),
    ).toThrowError(TypeError);
  });
  const hash = 'a'.repeat(64);
  // A database that fails the test if anything reaches it.
  const untouched = {
    withTransaction: () => {
      throw new Error('the database must not be reached');
    },
  } as unknown as Database;
  const attempt = (scope: unknown) =>
    withIdempotency(untouched, { scope: scope as never, key: KEY, requestHash: hash }, () =>
      Promise.resolve({ status: 200 }),
    );

  it('refuses a raw string as the scope, before the database', async () => {
    await expect(attempt('operator:a:POST:/x')).rejects.toThrowError('Invalid idempotency scope');
    await expect(attempt(undefined)).rejects.toThrowError('Invalid idempotency scope');
  });
  it('refuses forged scopes: Object.create, new, a plain object, a copy', async () => {
    const real = scopeOf('/p');
    const forged = [
      Object.create(IdempotencyScope.prototype, { value: { value: 'operator:a:POST:/x' } }),
      new (IdempotencyScope as unknown as new (v: string) => object)('operator:a:POST:/x'),
      { value: 'operator:a:POST:/x' },
      { ...real },
      Object.assign(Object.create(null), { value: 'x' }),
    ];
    for (const f of forged) {
      await expect(attempt(f)).rejects.toThrowError('Invalid idempotency scope');
      expect(() => computeRequestHash(hmacKey, { scope: f as never })).toThrowError(
        'Invalid idempotency scope',
      );
    }
  });
  it('has no public way to make a scope from text', () => {
    expect((IdempotencyScope as unknown as { create?: unknown }).create).toBeUndefined();
    expect(() => IdempotencyScope.issue(Symbol('x'), '/x')).toThrowError(
      'Invalid idempotency scope',
    );
    expect(() => IdempotencyScope.issue('issue' as never, '/x')).toThrowError(
      'Invalid idempotency scope',
    );
  });
  it('a scope cannot be changed after it is made', () => {
    const scope = scopeOf('/p');
    expect(Object.isFrozen(scope)).toBe(true);
    expect(() => {
      (scope as { value: string }).value = 'operator:evil:POST:/x';
    }).toThrowError(TypeError);
    expect(scope.value).toBe('operator:abc-1:POST:/p');
    expect(() => computeRequestHash(hmacKey, { scope })).not.toThrow();
  });
});

describe('canonicalJson', () => {
  it('sorts keys at every depth and keeps array order', () => {
    expect(canonicalJson({ b: [{ z: 1, a: 2 }], a: null })).toBe('{"a":null,"b":[{"a":2,"z":1}]}');
    expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]));
  });
  it('handles unicode and escapes consistently', () => {
    expect(canonicalJson({ é: 'ñ\n"', 日本: '😀' })).toBe('{"é":"ñ\\n\\"","日本":"😀"}');
  });
  it('treats an undefined value as an absent key, and undefined in an array as null', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }));
    expect(canonicalJson([undefined])).toBe('[null]');
    expect(canonicalJson(undefined)).toBe('null');
  });
  it('keeps numbers exact, and -0 like JSON', () => {
    expect(canonicalJson([1, 1.5, -0, 1e21 / 1e21, Number.MAX_SAFE_INTEGER])).toBe(
      '[1,1.5,0,1,9007199254740991]',
    );
  });
  it.each([
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['unsafe integer', 2 ** 53],
    ['BigInt', 10n],
    ['a function', () => 1],
    ['a Date', new Date(0)],
    ['a Map', new Map()],
  ])('refuses %s with a fixed 400', (_name, value) => {
    const p = problemOf(() => canonicalJson({ v: value }));
    expect(p.getStatus()).toBe(400);
    expect(p.detail).toBe('The request contains a value that cannot be processed.');
  });
  it('refuses a body nested deeper than 32 levels', () => {
    let v: unknown = 1;
    for (let i = 0; i < 40; i++) v = { a: v };
    expect(problemOf(() => canonicalJson(v)).getStatus()).toBe(400);
  });
});

describe('computeRequestHash', () => {
  const base = { scope: scopeOf('/p'), body: { a: 1, b: { c: [1, 2], d: 'x' } } };
  it('is 64 hex characters and ignores key order of body and query', () => {
    const h = computeRequestHash(hmacKey, { ...base, query: { x: '1', y: '2' } });
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(
      computeRequestHash(hmacKey, {
        scope: base.scope,
        body: { b: { d: 'x', c: [1, 2] }, a: 1 },
        query: { y: '2', x: '1' },
      }),
    ).toBe(h);
  });
  it('changes with body, array order, query, scope and secret', () => {
    const h = computeRequestHash(hmacKey, base);
    expect(computeRequestHash(hmacKey, { ...base, body: { a: 2 } })).not.toBe(h);
    expect(
      computeRequestHash(hmacKey, { ...base, body: { a: 1, b: { c: [2, 1], d: 'x' } } }),
    ).not.toBe(h);
    expect(computeRequestHash(hmacKey, { ...base, query: { q: '1' } })).not.toBe(h);
    expect(computeRequestHash(hmacKey, { ...base, scope: scopeOf('/q') })).not.toBe(h);
    expect(computeRequestHash(new Uint8Array(32).fill(8), base)).not.toBe(h);
  });
  it('does not let query and body run into each other', () => {
    const s = scopeOf('/p');
    expect(computeRequestHash(hmacKey, { scope: s, query: 'a', body: 'b' })).not.toBe(
      computeRequestHash(hmacKey, { scope: s, query: 'ab', body: '' }),
    );
  });
  it('refuses a short key; the hasher fails closed without a key', () => {
    expect(() => computeRequestHash(new Uint8Array(8), base)).toThrowError(TypeError);
    expect(() => IdempotencyHasher.fromConfig(undefined).hash(base)).toThrowError(/not configured/);
  });
});

describe('what may be stored', () => {
  const refused: [string, unknown][] = [
    ['password', { password: 'x' }],
    ['passwordHash', { passwordHash: 'x' }],
    ['nested accessToken', { a: [{ accessToken: 'x' }] }],
    ['refresh_token', { refresh_token: 'x' }],
    ['pin', { pin: '1234' }],
    ['newPin', { newPin: '1234' }],
    ['pincode', { pincode: '1234' }],
    ['pwd', { pwd: 'x' }],
    ['passwd', { passwd: 'x' }],
    ['privateKey', { privateKey: 'x' }],
    ['accessKey', { accessKey: 'x' }],
    ['sessionKey', { sessionKey: 'x' }],
    ['signature', { signature: 'x' }],
    ['cardNumber', { cardNumber: '4111111111111111' }],
    ['pan', { pan: '4111' }],
    ['iban', { iban: 'x' }],
    ['accountNumber', { accountNumber: '1' }],
    ['account', { account: '1' }],
    ['email', { email: 'a@b.c' }],
    ['phone', { phone: '0917' }],
    ['recoveryCode', { recoveryCode: 'x' }],
    ['recoveryCodes', { recoveryCodes: ['x'] }],
    ['apikey', { apikey: 'x' }],
    ['authorization', { authorization: 'x' }],
    ['a flag key holding text', { tokenCount: 'many' }],
    ['msisdn', { msisdn: '63917' }],
    ['mobile', { mobile: '0917' }],
    ['wallet', { wallet: '0917' }],
    ['gcashNumber', { gcashNumber: '0917' }],
    ['totpSeed', { totpSeed: 'x' }],
    ['verificationCode', { verificationCode: '123456' }],
    ['otpCode', { otpCode: '123456' }],
    ['sessionId', { sessionId: 'x' }],
    ['pass', { pass: 'x' }],
    ['pw', { pw: 'x' }],
    ['authorization alone', { authorization: 'paid' }],
    ['token alone', { token: 'paid' }],
    ['hash alone', { hash: 'paid' }],
    ['status key holding a long string', { authorizationStatus: 'x'.repeat(33) }],
    ['status key holding a sentence', { tokenStatus: 'not so fast' }],
    ['status key holding digits', { hashType: 'abc123' }],
    ['password with a status word', { passwordStatus: 'ok' }],
    ['a flag key holding text, deep', { failures: 0, tokenCount: { a: 'x' } }],
  ];
  it.each(refused)('refuses key: %s', (_n, body) => {
    expect(refuseToStore(body)).toMatch(/^secret_/);
  });

  const allowed: [string, unknown][] = [
    ['footprint', { footprint: 'x' }],
    ['hashtag', { hashtag: '#a' }],
    ['authorizationStatus', { authorizationStatus: 'paid' }],
    ['tokenStatus', { tokenStatus: 'revoked' }],
    ['hashType and tokenState', { hashType: 'argon_id', tokenState: 'in-use' }],
    [
      'walletId / mobility / passenger / bypass',
      { walletId: 'w1', mobility: true, passenger: 1, bypass: 1 },
    ],
    ['spinner / pinned', { spinner: 1, pinned: true }],
    ['accountId', { accountId: 'a1' }],
    ['panel / company', { panel: 1, company: 'x' }],
    ['id-only body', { id: '0b9f7c1e-3a5d-4f6b-8c2e-1d4a6b8c0e2f', version: 1, status: 'active' }],
    ['a count flag', { tokenCount: 3, passwordChangedAt: '2026-01-01T00:00:00Z' }],
    ['mustChangePassword', { mustChangePassword: true }],
    ['null body', null],
    ['list', [{ id: 'a' }, { id: 'b' }]],
    ['string with literal backslash-u0000', { note: 'a\\u0000b' }],
    ['uuid value', { v: '0b9f7c1e-3a5d-4f6b-8c2e-1d4a6b8c0e2f' }],
    ['short hex', { v: 'deadbeef' }],
  ];
  it.each(allowed)('accepts: %s', (_n, body) => {
    expect(refuseToStore(body)).toBeUndefined();
  });

  const values: [string, string][] = [
    ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc'],
    ['Bearer', 'Bearer abc.def'],
    ['bearer lower', 'bearer abc'],
    ['hex 32', 'a'.repeat(32)],
    ['hex 64 upper', 'AB'.repeat(32)],
    ['base64 40', 'Abcd1234'.repeat(5)],
    ['argon2', '$argon2id$v=19$m=65536,t=3,p=4$abc$def'],
    ['padded', `  ${'a'.repeat(32)}  `],
  ];
  it.each(values)('refuses a credential-shaped value: %s', (_n, v) => {
    expect(refuseToStore({ note: v })).toBe('secret_value');
    expect(refuseToStore([[v]])).toBe('secret_value');
  });
  it('accepts a long plain sentence and 31 hex characters', () => {
    expect(
      refuseToStore({ note: 'a'.repeat(31), text: 'The quick brown fox jumps over' }),
    ).toBeUndefined();
  });

  it('refuses a real NUL and lone surrogates, in values and keys, but not their text form', () => {
    expect(refuseToStore({ v: 'a\u0000b' })).toBe('not_storable');
    expect(refuseToStore({ v: 'a\uD800b' })).toBe('not_storable');
    expect(refuseToStore({ v: 'a\uDC00' })).toBe('not_storable');
    expect(refuseToStore({ ['k\u0000']: 1 })).toBe('not_storable');
    expect(refuseToStore({ v: 'ok 😀' })).toBeUndefined();
    expect(refuseToStore({ v: 'a\\u0000b' })).toBeUndefined();
  });
  it('skips only the credential-shape check for the named user text', () => {
    const body = { name: 'Bearer Bob', code: 'MNL' };
    expect(refuseToStore(body)).toBe('secret_value');
    expect(refuseToStore(body, ['name'])).toBeUndefined();
    expect(refuseToStore({ name: 'ok', note: 'Bearer Bob' }, ['name'])).toBe('secret_value');
    expect(refuseToStore({ name: 'a\u0000b' }, ['name'])).toBe('not_storable');
    expect(refuseToStore({ name: 'a\uD800b' }, ['name'])).toBe('not_storable');
    expect(refuseToStore({ name: ['Bearer Bob'] }, ['name'])).toBe('secret_value');
    expect(refuseToStore({ password: 'x' }, ['password' as 'name'])).toBe('secret_key');
  });

  it('keyNamesSecret matches the audit rule words', () => {
    expect(keyNamesSecret('passwordHash')).toBe(true);
    expect(keyNamesSecret('hashtag')).toBe(false);
  });
});

describe('purgeIdempotencyKeys', () => {
  it('refuses a retention below 24 hours before touching the database', async () => {
    await expect(purgeIdempotencyKeys({} as Database, 1)).rejects.toThrowError(RangeError);
    await expect(purgeIdempotencyKeys({} as Database, 24.5)).rejects.toThrowError(RangeError);
  });
});
