// Validates against the merged sources. The C# tests read the same example file.
import fs from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { expect, it } from 'vitest';
import { generateTypeScript } from '../scripts/generate.ts';
import { loadContract } from '../scripts/sources.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const { document } = loadContract(ROOT);
const example = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'examples/session.updated.json'), 'utf8'),
) as Record<string, unknown>;

const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
addFormats.default(ajv);
// Not JSON Schema keywords, but the references need the schemas at this path.
ajv.addVocabulary(Object.keys(document));
ajv.addSchema(document, 'api');

function compile(pointer: string) {
  const validate = ajv.getSchema(`api#/components/${pointer}`);
  if (!validate) throw new Error(`No schema ${pointer}`);
  return validate;
}
const isValid = (schema: string, value: unknown) => compile(`schemas/${schema}`)(value) as boolean;

const without = (field: string) =>
  Object.fromEntries(Object.entries(example).filter(([key]) => key !== field));

it.each([
  [{ amountMinor: 5000, currency: 'PHP' }],
  [{ amountMinor: -5000, currency: 'PHP' }],
  [{ amountMinor: Number.MAX_SAFE_INTEGER, currency: 'PHP' }],
  [{ amountMinor: 5000, currency: 'PHP', addedLater: true }],
])('accepts the money %j', (money) => {
  expect(isValid('Money', money)).toBe(true);
});

it.each([
  [{ amountMinor: 50.5, currency: 'PHP' }],
  [{ amountMinor: '5000', currency: 'PHP' }],
  [{ amountMinor: Number.MAX_SAFE_INTEGER + 1, currency: 'PHP' }],
  [{ amountMinor: Number.MIN_SAFE_INTEGER - 1, currency: 'PHP' }],
  [{ amountMinor: 5000 }],
  [{ currency: 'PHP' }],
  [{ amountMinor: 5000, currency: 'php' }],
  [{ amountMinor: 5000, currency: null }],
])('refuses the money %j', (money) => {
  expect(isValid('Money', money)).toBe(false);
});

it.each(['2026-12-20T06:00:00Z', '2026-12-20T06:00:00.123Z', '2026-12-20T06:00:00.123456Z'])(
  'accepts the time %s',
  (time) => {
    expect(isValid('UtcTimestamp', time)).toBe(true);
  },
);

it.each([
  '2026-12-20T06:00:00',
  '2026-12-20T14:00:00+08:00',
  '2026-12-20T06:00:00+00:00',
  '2026-12-20T06:00:00z',
  '2026-12-20 06:00:00Z',
  '2026-02-30T06:00:00Z',
  '2026-12-20T06:00:00.1234567Z',
  '2026-12-20',
])('refuses the time %s', (time) => {
  expect(isValid('UtcTimestamp', time)).toBe(false);
});

it('accepts the example event', () => {
  expect(isValid('EventEnvelope', example)).toBe(true);
  expect(isValid('KnownEvent', example)).toBe(true);
});

it('accepts added fields, and an unknown type only as an envelope', () => {
  expect(isValid('KnownEvent', { ...example, addedLater: 1 })).toBe(true);

  const unknown = { ...example, type: 'session.teleported', data: { anything: true } };
  expect(isValid('EventEnvelope', unknown)).toBe(true);
  expect(isValid('KnownEvent', unknown)).toBe(false);
});

it.each(['id', 'type', 'v', 'occurredAt', 'data'])('refuses an envelope without %s', (field) => {
  expect(isValid('EventEnvelope', without(field))).toBe(false);
});

it('accepts an envelope without branchId, but not a null one', () => {
  expect(isValid('EventEnvelope', without('branchId'))).toBe(true);
  expect(isValid('EventEnvelope', { ...example, branchId: null })).toBe(false);
});

it('refuses an event whose data does not match its type', () => {
  expect(isValid('KnownEvent', { ...example, data: {} })).toBe(false);
});

it('accepts a problem with a code this version does not know', () => {
  const problem = { status: 409, title: 'Conflict', code: 'added_later' };
  expect(isValid('Problem', problem)).toBe(true);
  expect(isValid('Problem', { status: 409, title: 'Conflict' })).toBe(false);
});

it.each([
  [1, true],
  [0, false],
  [1.5, false],
])('checks the version %j', (version, valid) => {
  expect(isValid('EntityVersion', version)).toBe(valid);
});

it.each(Object.keys(document.components.schemas))('%s has only known keywords', (name) => {
  expect(() => compile(`schemas/${name}`)).not.toThrow();
});

it('has only known keywords in the OpenAPI part', async () => {
  await expect(generateTypeScript(document)).resolves.toContain('interface paths');
});

// Clients depend on these. Changing one is a breaking change, not only a change of this test.
it('keeps the shared parameters', () => {
  expect(document.components.parameters).toMatchObject({
    IdempotencyKey: { name: 'Idempotency-Key', in: 'header', required: true },
    Cursor: { name: 'cursor', in: 'query' },
    Limit: { name: 'limit', in: 'query', schema: { minimum: 1, maximum: 200, default: 50 } },
  });
});

it.each([
  ['0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4b11', true],
  ['0198F2A4-7C1E-7B3A-9D52-1F6A0C9E4B11', false],
  ['0198f2a47c1e7b3a9d521f6a0c9e4b11', false],
])('checks the idempotency key %s', (key, valid) => {
  expect(compile('parameters/IdempotencyKey/schema')(key)).toBe(valid);
});

it('keeps the name nextCursor', () => {
  expect(isValid('PageInfo', {})).toBe(true);
  expect(isValid('PageInfo', { nextCursor: 5 })).toBe(false);
});

it.each([
  'validation_failed',
  'unauthenticated',
  'forbidden',
  'not_found',
  'stale_version',
  'idempotency_key_missing',
  'idempotency_key_reused',
  'rate_limited',
  'internal_error',
  'bad_request',
  'method_not_allowed',
  'payload_too_large',
  'unsupported_media_type',
  'not_ready',
])('keeps the problem code %s', (code) => {
  expect(isValid('KnownProblemCode', code)).toBe(true);
});

it.each([
  'unknown_field',
  'required',
  'invalid_type',
  'invalid_format',
  'invalid_value',
  'too_small',
  'too_big',
  'password_too_weak',
  'password_unchanged',
])('keeps the field problem code %s', (code) => {
  expect(isValid('KnownFieldProblemCode', code)).toBe(true);
});
