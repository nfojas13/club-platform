import { describe, expect, it } from 'vitest';
import { REDACTED, redact, redactString } from './redact.js';

describe('redact', () => {
  it.each([
    'password',
    'newPassword',
    'access_token',
    'refreshToken',
    'Authorization',
    'authorization',
    'cookie',
    'Set-Cookie',
    'apiKey',
    'api_key',
    'X-Api-Key',
    'clientSecret',
    'webhookSignature',
    'auth',
    'x-auth',
    'authToken',
    'jwt',
    'dsn',
    'connectionString',
  ])('masks the value of the key %s', (key) => {
    expect(redact({ [key]: 'value-to-hide' })).toEqual({ [key]: REDACTED });
  });

  it('masks nested keys, inside arrays too', () => {
    const out = redact({
      req: { headers: { authorization: 'Bearer abc', accept: 'json' } },
      list: [{ token: 't' }],
    });
    expect(out).toEqual({
      req: { headers: { authorization: REDACTED, accept: 'json' } },
      list: [{ token: REDACTED }],
    });
  });

  it.each(['rawBody', 'raw_body', 'raw-body'])('masks the value of the key %s', (key) => {
    expect(redact({ [key]: 'value-to-hide' })).toEqual({ [key]: REDACTED });
  });

  it.each([
    ['rawBody', (bytes: Buffer) => ({ rawBody: bytes })],
    ['req.rawBody', (bytes: Buffer) => ({ req: { rawBody: bytes } })],
    ['a Buffer under an ordinary key', (bytes: Buffer) => ({ data: bytes })],
    ['a typed array in a list', (bytes: Buffer) => ({ list: [new Uint8Array(bytes)] })],
  ])('writes neither the text nor the byte values of %s', (_name, wrap) => {
    const out = JSON.stringify(redact(wrap(Buffer.from('hunter2'))));
    expect(out).not.toContain('hunter2');
    // "hu" as numbers, in an array or as an object with numbered keys.
    expect(out).not.toMatch(/104\D+117/);
    expect(out).toMatch(/\[binary\]|\[redacted\]/);
  });

  it('masks credentials in connection strings and bearer tokens inside text', () => {
    expect(redactString('connect postgres://app:hunter2@db:5432/club failed')).toBe(
      `connect postgres://${REDACTED}@db:5432/club failed`,
    );
    expect(redactString('header was Bearer abcdefgh12345678')).toBe(
      `header was Bearer ${REDACTED}`,
    );
  });

  it('keeps the message and masks credentials of an Error', () => {
    const out = redact(new Error('cannot reach redis://:pw123@cache:6379')) as {
      message: string;
      type: string;
    };
    expect(out.type).toBe('Error');
    expect(out.message).toBe(`cannot reach redis://${REDACTED}@cache:6379`);
  });

  it('does not change its argument and survives cycles and deep objects', () => {
    const input: Record<string, unknown> = { password: 'p' };
    input.self = input;
    const out = redact(input) as Record<string, unknown>;
    expect(input.password).toBe('p');
    expect(out.password).toBe(REDACTED);
    expect(out.self).toBe('[circular]');
    let deep: unknown = { leaf: 1 };
    for (let i = 0; i < 20; i++) deep = { next: deep };
    expect(JSON.stringify(redact(deep))).toContain('[truncated]');
  });

  it('passes numbers, booleans, null and dates through', () => {
    expect(redact({ n: 1, b: true, z: null, d: new Date('2026-01-01T00:00:00Z') })).toEqual({
      n: 1,
      b: true,
      z: null,
      d: '2026-01-01T00:00:00.000Z',
    });
  });

  it('does not mask words that only contain "auth" such as author', () => {
    expect(redact({ author: 'ana', authenticated: true })).toEqual({
      author: 'ana',
      authenticated: true,
    });
  });
});

describe('redactString credential shapes', () => {
  it.each([
    ['a raw @ in the password', 'postgres://u:p@ss@host:5432/db', 'p@ss'],
    ['a password with a slash', 'postgres://u:pa/ss@host:5432/db', 'pa/ss'],
    ['userinfo without a colon', 'https://tok123abc@host/path', 'tok123abc'],
    ['an empty user', 'redis://:hunter2@cache:6379', 'hunter2'],
    ['a short Bearer token', 'Authorization failed for Bearer abc123', 'abc123'],
    ['a Basic header', 'sent Basic dXNlcjpwdw==', 'dXNlcjpwdw'],
    ['password=', 'login password=hunter2 failed', 'hunter2'],
    ['password: with quotes', 'body {"password": "hunter2"} rejected', 'hunter2'],
    ['token=', 'retry with token=abc.def.ghi now', 'abc.def.ghi'],
    ['secret=', 'secret=xyz987', 'xyz987'],
    ['authorization:', 'authorization: Bearer abc1', 'abc1'],
    ['auth=', 'auth=s3cretvalue', 's3cretvalue'],
    ['jwt=', 'jwt=eyJhbGciOi', 'eyJhbGciOi'],
    ['dsn=', 'dsn=https://key@sentry.io/1', 'key@'],
    ['a query string token', 'GET /cb?state=1&access_token=Zk9d8&x=2', 'Zk9d8'],
    ['an API key in a query', 'https://api.test/v1?api_key=K3Y123&q=1', 'K3Y123'],
    ['x-auth header text', 'x-auth: sometoken', 'sometoken'],
    ['cookie text', 'cookie=session123; path=/', 'session123'],
  ])('masks %s', (_name, text, secret) => {
    const out = redactString(text);
    expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
  });

  it('leaves ordinary text alone', () => {
    for (const text of [
      'request completed',
      'Mapped {/api/v1/health/live, GET} route',
      'user ana logged in',
      'mail ana@club.test',
    ]) {
      expect(redactString(text)).toBe(text);
    }
  });
});

describe('what a PC and its setup code hold never reaches a log', () => {
  const fake = 'A'.repeat(43);

  it.each(['setupKey', 'setupCode', 'staffCode', 'recoveryCode', 'setup_key', 'Staff-Code'])(
    'masks the value of the key %s',
    (key) => {
      expect(redact({ outer: [{ [key]: fake }] })).toEqual({ outer: [{ [key]: REDACTED }] });
      expect(redactString(`${key}=${fake}`)).not.toContain(fake);
    },
  );

  it.each([
    `CLUB1:club.example.test:${fake}`,
    `image holds CLUB1:club.example.test:8443:${fake}, keep it safe`,
    `{"text":"CLUB1:club.example.test:${fake}"}`,
    `club1:x:${fake}`,
  ])('masks a setup code inside %s', (text) => {
    expect(redactString(text)).not.toContain(fake);
    expect(JSON.stringify(redact({ note: text, error: new Error(text) }))).not.toContain(fake);
  });
});
