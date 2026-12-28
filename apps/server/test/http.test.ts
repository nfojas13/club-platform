import fs from 'node:fs';
import { gzipSync } from 'node:zlib';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HealthService } from '../src/modules/health/index.js';
import { addressOf, startTestApi, type TestApi } from './helpers.js';
import { SampleModule } from './sample.module.js';

// The merged contract that @club/contracts publishes.
const document = JSON.parse(
  fs.readFileSync(
    new URL('../../../packages/contracts/generated/openapi.json', import.meta.url),
    'utf8',
  ),
) as Record<string, unknown>;
const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
addFormats.default(ajv);
ajv.addVocabulary(Object.keys(document));
ajv.addSchema(document, 'api');

function contract(pointer: string) {
  const validate = ajv.getSchema(`api#${pointer}`);
  if (!validate) throw new Error(`No contract schema at ${pointer}`);
  return validate;
}
const HEALTH_200 = '/paths/~1health~1live/get/responses/200/content/application~1json/schema';
const PROBLEM = '/components/responses/Problem/content/application~1problem+json/schema';

let api: TestApi;
beforeAll(async () => {
  api = await startTestApi([SampleModule]);
});
afterAll(async () => {
  await api.close();
});

const url = (path: string) => `${api.base}/api/v1${path}`;
const internal = (path: string) => `${api.internalBase}/api/v1${path}`;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url(path), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

async function expectProblem(
  res: Response,
  status: number,
  code: string,
): Promise<Record<string, unknown>> {
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
  const body = (await res.json()) as Record<string, unknown>;
  expect(contract(PROBLEM)(body), JSON.stringify(contract(PROBLEM).errors)).toBe(true);
  expect(body).toMatchObject({ status, code });
  return body;
}

describe('health', () => {
  it('GET /api/v1/health/live matches the contract', async () => {
    const res = await fetch(internal('/health/live'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    const body: unknown = await res.json();
    expect(contract(HEALTH_200)(body)).toBe(true);
    expect(body).toEqual({ status: 'ok' });
  });

  it('GET /api/v1/health/ready answers like live while nothing is registered', async () => {
    const res = await fetch(internal('/health/ready'));
    expect(res.status).toBe(200);
    expect(contract(HEALTH_200)(await res.json())).toBe(true);
  });

  it('listens on 127.0.0.1 only', () => {
    expect(addressOf(api.app).address).toBe('127.0.0.1');
    expect(addressOf(api.internalApp).address).toBe('127.0.0.1');
  });

  it('ready answers 503 with a problem when a registered check fails, and live stays 200', async () => {
    const health = api.app.get(HealthService);
    health.register({ name: 'database', check: () => Promise.reject(new Error('password=x')) });
    health.register({ name: 'redis', check: () => Promise.resolve(false) });
    health.register({ name: 'fine', check: () => Promise.resolve() });
    const res = await fetch(internal('/health/ready'));
    const body = await expectProblem(res, 503, 'not_ready');
    expect(body.detail).toBe('Not ready: database, redis');
    expect(JSON.stringify(body)).not.toContain('password');
    expect((await fetch(internal('/health/live'))).status).toBe(200);
  });
});

// What both listeners share. Each has a known GET route that needs no database.
describe.each([
  { listener: 'public', base: () => api.base, path: '/test-only/denied', status: 403 },
  { listener: 'internal', base: () => api.internalBase, path: '/health/live', status: 200 },
])('the $listener listener', ({ base, path, status }) => {
  const get = async (headers: Record<string, string> = {}) => {
    const res = await fetch(`${base()}/api/v1${path}`, { headers });
    expect(res.status).toBe(status);
    return res;
  };

  it('does not announce the framework', async () => {
    expect((await get()).headers.has('x-powered-by')).toBe(false);
  });

  it('generates a request ID and returns it', async () => {
    expect((await get()).headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('propagates a plain request ID from the client', async () => {
    const res = await get({ 'X-Request-Id': 'client-req-12345' });
    expect(res.headers.get('x-request-id')).toBe('client-req-12345');
  });

  it.each(['short', 'has spaces in it!', 'x'.repeat(200), 'line\\nbreak-attempt-1'])(
    'replaces the unusable request ID %j',
    async (value) => {
      const res = await get({ 'X-Request-Id': value });
      expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    },
  );

  it('answers a path outside the prefix with a problem', async () => {
    await expectProblem(await fetch(`${base()}${path}`), 404, 'not_found');
  });

  it('wrong method on a known path: 404 problem (Nest does not tell the methods apart)', async () => {
    const res = await fetch(`${base()}/api/v1${path}`, { method: 'DELETE' });
    await expectProblem(res, 404, 'not_found');
  });
});

describe('request ID', () => {
  it('is on the access log line, and the line has no query string, headers or body', async () => {
    api.capture.raw.length = 0;
    await post(
      '/test-only/things?token=query-secret-1',
      { name: 'a', quantity: 1, password: 'body-secret-2' },
      {
        Authorization: 'Bearer header-secret-3-xxxxxxxx',
        Cookie: 'refresh=cookie-secret-4',
        'X-Request-Id': 'trace-me-123456',
      },
    );
    const line = api.capture.lines.find((l) => l.msg === 'request completed');
    expect(line).toMatchObject({
      requestId: 'trace-me-123456',
      method: 'POST',
      path: '/api/v1/test-only/things',
      status: 400,
    });
    expect(typeof line?.durationMs).toBe('number');
    expect(api.capture.text).not.toMatch(/secret-\d/);
  });

  it('is present on every error kind', async () => {
    for (const res of [
      await fetch(url('/nope')),
      await post('/test-only/things', '{bad json'),
      await fetch(url('/test-only/boom')),
    ]) {
      expect(res.headers.get('x-request-id')).toBeTruthy();
    }
  });
});

describe('errors use the contract problem format', () => {
  it('unknown route: 404 not_found', async () => {
    const body = await expectProblem(await fetch(url('/does/not/exist')), 404, 'not_found');
    expect(body).toEqual({ title: 'Not found', status: 404, code: 'not_found' });
  });

  it('malformed JSON: 400 bad_request, without the parser message', async () => {
    const body = await expectProblem(
      await post('/test-only/things', '{"name": "x", oops'),
      400,
      'bad_request',
    );
    expect(JSON.stringify(body)).not.toMatch(/Unexpected|position|token/i);
  });

  it('UTF-8 text outside ASCII arrives unchanged', async () => {
    const res = await post('/test-only/things', { name: 'ñ ₱ 😀', quantity: 1 });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ name: 'ñ ₱ 😀' });
  });

  it('a body that is not valid UTF-8: 400 bad_request, and the body is not logged', async () => {
    api.capture.raw.length = 0;
    // What Windows PowerShell 5.1 sends for a string body: "ñ" as the single Latin-1 byte F1.
    const res = await fetch(url('/test-only/things'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{"name":"secret-ñ-1","quantity":1}', 'latin1'),
    });
    const body = await expectProblem(res, 400, 'bad_request');
    expect(body.detail).toBe('The request body is not valid UTF-8.');
    expect(res.headers.get('x-request-id')).toBeTruthy();
    expect(api.capture.text).not.toContain('secret-');
  });

  const latin1 = Buffer.from('{"name":"ñ","quantity":1}', 'latin1');
  const utf8 = Buffer.from('{"name":"ñ","quantity":1}', 'utf8');
  const send = (body: Buffer, headers: Record<string, string> = {}) =>
    fetch(url('/test-only/things'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });

  it.each(['charset=UTF-8', 'charset="utf-8"'])(
    'Latin-1 bytes sent with %s: 400',
    async (charset) => {
      const res = await send(latin1, { 'content-type': `application/json; ${charset}` });
      const body = await expectProblem(res, 400, 'bad_request');
      expect(body.detail).toBe('The request body is not valid UTF-8.');
    },
  );

  it('a utf-16le body that says so is accepted', async () => {
    const res = await send(Buffer.from('{"name":"ñ","quantity":1}', 'utf16le'), {
      'content-type': 'application/json; charset=utf-16le',
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ name: 'ñ' });
  });

  it('a compressed body is checked after it is unpacked', async () => {
    const gzip = { 'content-encoding': 'gzip' };
    const refused = await send(gzipSync(latin1), gzip);
    const body = await expectProblem(refused, 400, 'bad_request');
    expect(body.detail).toBe('The request body is not valid UTF-8.');
    const accepted = await send(gzipSync(utf8), gzip);
    expect(accepted.status).toBe(201);
    expect(await accepted.json()).toMatchObject({ name: 'ñ' });
  });

  it('an empty body gets the validation answer, not the UTF-8 one', async () => {
    await expectProblem(await send(Buffer.alloc(0)), 400, 'validation_failed');
  });

  it('too large a body: 413', async () => {
    await expectProblem(
      await post('/test-only/things', { name: 'x'.repeat(300_000) }),
      413,
      'payload_too_large',
    );
  });

  it('unexpected exception: 500 with fixed text, no stack, no message, no path', async () => {
    api.capture.raw.length = 0;
    const res = await fetch(url('/test-only/boom'), {
      headers: { 'X-Request-Id': 'boom-request-1' },
    });
    const body = await expectProblem(res, 500, 'internal_error');
    expect(body).toEqual({ title: 'Internal server error', status: 500, code: 'internal_error' });
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/exploded|postgres|C:|\.ts|stack/i);
    // The log has what an operator needs, with the password masked.
    const logged = api.capture.lines.find((l) => l.msg === 'unhandled error');
    expect(logged).toMatchObject({
      level: 'error',
      requestId: 'boom-request-1',
      path: '/api/v1/test-only/boom',
    });
    expect(JSON.stringify(logged)).toContain('exploded');
    expect(api.capture.text).not.toContain('http-secret');
  });

  it('an error raised on purpose keeps its code and detail', async () => {
    const body = await expectProblem(await fetch(url('/test-only/denied')), 403, 'forbidden');
    expect(body.detail).toBe('You may not do this.');
  });
});

describe('request validation refuses unknown fields', () => {
  it('accepts a valid body and returns it', async () => {
    const res = await post('/test-only/things', { name: 'chair', quantity: 2, tags: ['a'] });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ name: 'chair', quantity: 2, tags: ['a'] });
  });

  it('refuses a field that is not in the schema, and names it', async () => {
    const body = await expectProblem(
      await post('/test-only/things', { name: 'chair', quantity: 2, isAdmin: true }),
      400,
      'validation_failed',
    );
    expect(body.errors).toEqual([{ pointer: '/isAdmin', code: 'unknown_field' }]);
  });

  it('escapes "/" and "~" in a field name in the pointer', async () => {
    const body = await expectProblem(
      await post('/test-only/things', { name: 'a', quantity: 1, 'a/b~c': 1 }),
      400,
      'validation_failed',
    );
    expect(body.errors).toEqual([{ pointer: '/a~1b~0c', code: 'unknown_field' }]);
  });

  it.each([
    ['a nested object', { a: { b: 'ok', evil: 1 } }, '/a/evil'],
    ['an object in an array', { l: [{ n: 1 }, { n: 2, evil: 1 }] }, '/l/1/evil'],
    ['the first object in an array', { l: [{ evil: 1 }] }, '/l/0/evil'],
    ['a record value', { m: { key: { k: 'v', evil: 1 } } }, '/m/key/evil'],
  ])('refuses an unknown field in %s, and never strips it', async (_name, extra, pointer) => {
    const body = await expectProblem(
      await post('/test-only/things', { name: 'chair', quantity: 2, ...extra }),
      400,
      'validation_failed',
    );
    expect(body.errors).toEqual([{ pointer, code: 'unknown_field' }]);
  });

  it('refuses an unknown field in every branch of a union', async () => {
    const res = await post('/test-only/things', { name: 'c', quantity: 1, u: { x: 'a', evil: 1 } });
    const body = await expectProblem(res, 400, 'validation_failed');
    expect(body.errors).toHaveLength(1);
  });

  it('accepts and returns valid nested values unchanged', async () => {
    const valid = { name: 'c', quantity: 1, a: { b: 'x' }, l: [{ n: 1 }], m: { k1: { k: 'v' } } };
    const res = await post('/test-only/things', valid);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual(valid);
  });

  it('lists each wrong field without echoing the values', async () => {
    const body = await expectProblem(
      await post('/test-only/things', { name: '', quantity: 'secret-value-123' }),
      400,
      'validation_failed',
    );
    expect(body.errors).toEqual(
      expect.arrayContaining([
        { pointer: '/name', code: 'too_small' },
        { pointer: '/quantity', code: 'invalid_type' },
      ]),
    );
    expect(body.errors).not.toHaveLength(0);
    expect(JSON.stringify(body)).not.toContain('secret-value-123');
  });

  it('names a missing required field as required', async () => {
    const body = await expectProblem(
      await post('/test-only/things', { name: 'x' }),
      400,
      'validation_failed',
    );
    expect(body.errors).toEqual([{ pointer: '/quantity', code: 'required' }]);
  });

  it('refuses a missing body with a list of the fields', async () => {
    const res = await fetch(url('/test-only/things'), { method: 'POST' });
    const body = await expectProblem(res, 400, 'validation_failed');
    expect(body.errors).toEqual(
      expect.arrayContaining([
        { pointer: '/name', code: 'required' },
        { pointer: '/quantity', code: 'required' },
      ]),
    );
  });

  it('uses only the field codes of the contract', async () => {
    const known = [
      'unknown_field',
      'required',
      'invalid_type',
      'invalid_format',
      'invalid_value',
      'too_small',
      'too_big',
      'password_too_weak',
      'password_unchanged',
    ];
    const res = await post('/test-only/things', {
      name: 5,
      quantity: 0.5,
      tags: 'x',
      evil: 1,
      a: [],
      l: 'x',
    });
    const body = await expectProblem(res, 400, 'validation_failed');
    for (const e of body.errors as { code: string }[]) expect(known).toContain(e.code);
  });
});
