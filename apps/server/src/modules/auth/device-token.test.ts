import { describe, expect, it } from 'vitest';
import { Secret } from '../../common/secret.js';
import { AccessTokenService } from './access-token.js';
import { DeviceTokenService } from './device-token.js';

const key = new Secret('a'.repeat(48));
const tokens = new DeviceTokenService(key, 'k1');
const claims = { deviceId: 'd', branchId: 'b', setupKeyId: 's', bootId: 'boot' };
const now = new Date('2027-01-01T00:00:00Z');
const later = (seconds: number) => new Date(now.getTime() + seconds * 1000);

describe('device tokens', () => {
  it('returns what it was bound to, until it expires', () => {
    const { token, expiresAt } = tokens.sign(claims, 600, now);
    expect(expiresAt).toEqual(later(600));
    expect(tokens.verify(token, later(599))).toEqual(claims);
    expect(tokens.verify(token, later(600))).toBeUndefined();
  });

  it('rule-10 is a separate audience from operator tokens, in both directions', () => {
    const operators = new AccessTokenService(key, 'k1', 900);
    const operator = operators.sign({ sub: 'o', sid: 's', av: 1 }, now);
    expect(tokens.verify(operator.token, now)).toBeUndefined();
    expect(operators.verify(tokens.sign(claims, 600, now).token, now)).toBeUndefined();
  });

  it('refuses a changed token and one of another key', () => {
    const { token } = tokens.sign(claims, 600, now);
    const [head, , signature] = token.split('.');
    const body = Buffer.from(JSON.stringify({ sub: 'x' })).toString('base64url');
    expect(tokens.verify(`${head}.${body}.${signature}`, now)).toBeUndefined();
    expect(new DeviceTokenService(new Secret('b'.repeat(48)), 'k1').verify(token, now)).toBe(
      undefined,
    );
    expect(tokens.verify('nonsense', now)).toBeUndefined();
  });
});
