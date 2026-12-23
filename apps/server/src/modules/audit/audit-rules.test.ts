import { describe, expect, it } from 'vitest';
import { auditChangesAcceptable, classifyKey, keyWords, looksLikeSecret } from './audit-rules.js';

describe('key rules', () => {
  it('splits camelCase and snake_case into words', () => {
    expect(keyWords('newPin')).toEqual(['new', 'pin']);
    expect(keyWords('passwordChangedAt')).toEqual(['password', 'changed', 'at']);
    expect(keyWords('API_key2')).toEqual(['api', 'key']);
    expect(keyWords('')).toEqual([]);
  });

  it.each([
    'password',
    'newPassword',
    'tokenHash',
    'api_key',
    'Authorization',
    'newPin',
    'otp',
    'cvv',
  ])('refuses %s', (key) => {
    const verdict = classifyKey(key);
    expect(verdict.secret && !verdict.exempt).toBe(true);
  });

  it.each(['username', 'displayName', 'status', 'pinned', 'spinning', 'sessionId', 'oldValue'])(
    'accepts %s',
    (key) => {
      expect(classifyKey(key).secret).toBe(false);
    },
  );

  it.each([
    'credentialChanged',
    'passwordChangedAt',
    'mustChangePassword',
    'passwordChangeFailures',
    'tokenCount',
    'pinRequired',
  ])('treats %s as a flag that names a secret', (key) => {
    expect(classifyKey(key)).toEqual({ secret: true, exempt: true });
  });
});

describe('value rules', () => {
  it.each([
    '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaA',
    'a'.repeat(64),
    'A1'.repeat(40),
    'Bearer abc',
    '  bearer\tabc',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
    'dGhpc2lzYXJhbmRvbXRva2VuMTIzNDU2Nzg5MDEyMzQ1Ng',
  ])('sees %s as a secret', (value) => {
    expect(looksLikeSecret(value)).toBe(true);
  });

  it.each(['Main Branch', 'a'.repeat(63), 'x'.repeat(50), 'Bearing', '2026-12-22T10:00:00Z', ''])(
    'lets %j pass',
    (value) => {
      expect(looksLikeSecret(value)).toBe(false);
    },
  );
});

describe('auditChangesAcceptable', () => {
  it('accepts plain old/new pairs and flags', () => {
    expect(
      auditChangesAcceptable({
        status: { old: 'active', new: 'disabled' },
        credentialChanged: { new: true },
        passwordChangedAt: { new: '2026-12-22T10:00:00.000Z' },
      }),
    ).toBe(true);
  });
  it('refuses a secret key at any depth and a secret value anywhere', () => {
    expect(auditChangesAcceptable({ a: { newPassword: 'x' } })).toBe(false);
    expect(auditChangesAcceptable({ a: [{ tokenHash: 1 }] })).toBe(false);
    expect(auditChangesAcceptable({ name: { new: 'Bearer abc' } })).toBe(false);
  });
  it('is strict below a flag that names a secret', () => {
    expect(auditChangesAcceptable({ credentialChanged: { new: 'yes' } })).toBe(false);
    expect(auditChangesAcceptable({ credentialChanged: { new: null, old: 3 } })).toBe(true);
    expect(auditChangesAcceptable({ credentialChanged: { new: '2026-12-22' } })).toBe(true);
  });
});
