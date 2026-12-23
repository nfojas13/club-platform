import { describe, expect, it } from 'vitest';
import { containsSecret } from './audit-text.js';

describe('containsSecret', () => {
  it.each([
    'sk_live_a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
    'whsec_a1B2c3D4e5F6g7H8i9J0k1L2m3N4',
    'deadbeefdeadbeefdeadbeefdeadbeef',
    'my password is hunter2',
    'password hunter2',
    'pwd hunter2',
    'pw: hunter2',
    'Passwort: Hunter#9',
    'раssword is hunter2',
    'connect to https://admin:s3cret@host/db',
    'recovery code: abcd-efgh-1234',
    'backup codes 7f3a-91bc-22d0',
    'otp 123456',
    'code is 884213',
    'token=abc123',
    'pin: 4821',
    'Authorization: Basic dXNlcjpwYXNz',
    'x eyJhbGciOi.eyJzdWIi.sig',
    'otp seed JBSWY3DPEHPK3PXP',
    '\u200BBearer abc.def',
    'Bear\u200Ber abc',
    '\uFEFF$argon2id$v=19$m=1$abc',
    'ＢＥＡＲＥＲ abcdef',
    'a1'.repeat(25),
    'see: ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'AKIAABCDEFGHIJKLMNOP',
  ])('finds a secret in %j', (text) => {
    expect(containsSecret(text)).toBe(true);
  });

  it.each([
    'Customer asked for refund',
    'Opening a new club',
    'Nagbayad na ang customer, ibalik ang bayad sa kanya',
    'Si José ay humingi ng refund para sa PC #12',
    'Duplicate charge, invoice 0197c0a8-0000-7000-8000-000000000001',
    'Customer forgot password, reset requested',
    'The key is broken',
    'OTP is expired',
    'Token is invalid',
    'Wrong password is entered 3 times',
    'Reset password requested for PC 12',
    'Customer lost the key card',
    'PIN pad is broken',
    'Secret menu item removed',
    'Customer forgot pin 3 times',
    'Token of appreciation, 5 free minutes',
    'Key account manager approved',
    'code of conduct reminder',
    'Basic training package',
    'Bearing replaced on fan',
    'Séance — café “Mañana”',
    '',
  ])('lets %j pass', (text) => {
    expect(containsSecret(text)).toBe(false);
  });
});
