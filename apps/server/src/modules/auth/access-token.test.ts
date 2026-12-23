import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Secret } from '../../common/secret.js';
import { AccessTokenService } from './access-token.js';

const key = new Secret('Zk3vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMa');
const service = new AccessTokenService(key, 'k1', 900);
const now = new Date('2026-12-22T10:00:00Z');
const claims = {
  sub: '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4b11',
  sid: '0198f2a4-8d2f-7c4b-8e63-2a7b1d0f5c22',
  av: 3,
};
const swap = (token: string, index: number, replace: (part: string) => string) =>
  token
    .split('.')
    .map((p, i) => (i === index ? replace(p) : p))
    .join('.');

describe('AccessTokenService', () => {
  it('signs a token that names the session and expires after the lifetime', () => {
    const signed = service.sign(claims, now);
    expect(signed.expiresAt.toISOString()).toBe('2026-12-22T10:15:00.000Z');
    expect(service.verify(signed.token, now)).toMatchObject(claims);
  });

  it('carries the password-change scope only when given', () => {
    const scoped = service.sign({ ...claims, scp: 'password_change' }, now);
    expect(service.verify(scoped.token, now)?.scp).toBe('password_change');
    expect(service.verify(service.sign(claims, now).token, now)?.scp).toBeUndefined();
  });

  it('refuses an expired token', () => {
    const { token } = service.sign(claims, now);
    expect(service.verify(token, new Date('2026-12-22T10:15:00Z'))).toBeUndefined();
  });

  it('refuses a changed payload, a changed signature, another key and another key id', () => {
    const { token } = service.sign(claims, now);
    const forged = Buffer.from(JSON.stringify({ ...claims, av: 9 })).toString('base64url');
    expect(
      service.verify(
        swap(token, 1, () => forged),
        now,
      ),
    ).toBeUndefined();
    expect(
      service.verify(
        swap(token, 2, (s) => `${s.slice(0, -2)}AA`),
        now,
      ),
    ).toBeUndefined();
    const other = new AccessTokenService(
      new Secret('Qx9vQ8mT2n0Zk7LwH5aYb1cRf9sPd4eGjUo6iNtXvKzMb'),
      'k1',
      900,
    );
    expect(other.verify(token, now)).toBeUndefined();
    expect(new AccessTokenService(key, 'k2', 900).verify(token, now)).toBeUndefined();
  });

  it('never accepts alg none or another algorithm from the token', () => {
    const { token } = service.sign(claims, now);
    const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'at+jwt', kid: 'k1' })).toString(
      'base64url',
    );
    expect(
      service.verify(
        swap(token, 0, () => none),
        now,
      ),
    ).toBeUndefined();
    expect(service.verify(`${none}.${token.split('.')[1]}.`, now)).toBeUndefined();
  });

  it('answers undefined, not an error, for junk', () => {
    for (const junk of ['', 'a.b', 'a.b.c', '....', 'x'.repeat(5000)]) {
      expect(service.verify(junk, now)).toBeUndefined();
    }
  });

  it('refuses a token signed with the right key but another algorithm or type (the header is pinned)', () => {
    const { token } = service.sign(claims, now);
    const payload = token.split('.')[1]!;
    const signed = (header: object, algorithm: 'sha256' | 'sha512') => {
      const h = Buffer.from(JSON.stringify(header)).toString('base64url');
      const sig = createHmac(algorithm, key.reveal()).update(`${h}.${payload}`).digest('base64url');
      return `${h}.${payload}.${sig}`;
    };
    expect(
      service.verify(signed({ alg: 'HS256', typ: 'at+jwt', kid: 'k1' }, 'sha256'), now),
    ).toBeDefined();
    expect(
      service.verify(signed({ alg: 'HS512', typ: 'at+jwt', kid: 'k1' }, 'sha512'), now),
    ).toBeUndefined();
    expect(
      service.verify(signed({ alg: 'HS256', typ: 'JWT', kid: 'k1' }, 'sha256'), now),
    ).toBeUndefined();
    expect(service.verify(signed({ alg: 'HS256', typ: 'at+jwt' }, 'sha256'), now)).toBeUndefined();
  });
});
