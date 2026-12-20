import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { generateTypeScript } from '../scripts/generate.ts';
import { findDrift, writeOutput } from '../scripts/output.ts';
import { loadContract, type JsonObject } from '../scripts/sources.ts';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'club-contracts-test-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const write = (file: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
};

const OUTPUT = new Map([
  ['generated/openapi.json', '{}\n'],
  ['src/generated/api.ts', 'export {};\n'],
]);

it('finds no drift right after writing, and removes leftovers', () => {
  write('src/generated/old.ts', '');
  writeOutput(root, OUTPUT);
  expect(findDrift(root, OUTPUT)).toEqual([]);
});

it.each<[string, () => void]>([
  ['missing: src/generated/api.ts', () => fs.rmSync(path.join(root, 'src/generated/api.ts'))],
  ['differs: src/generated/api.ts', () => write('src/generated/api.ts', 'export {}\n')],
  ['differs: src/generated/api.ts', () => write('src/generated/api.ts', 'export {};\r\n')],
  ['leftover: src/generated/sub/old.ts', () => write('src/generated/sub/old.ts', '')],
  [
    'leftover: csharp/Club.Contracts/Generated/Old.g.cs',
    () => write('csharp/Club.Contracts/Generated/Old.g.cs', ''),
  ],
])('reports %s', (problem, change) => {
  writeOutput(root, OUTPUT);
  change();
  expect(findDrift(root, OUTPUT)).toEqual([problem]);
});

const ENVELOPE = {
  type: 'object',
  required: ['type'],
  properties: { type: { type: 'string' }, data: { type: 'object' } },
};
const EVENT = {
  allOf: [
    { $ref: '#/$defs/EventEnvelope' },
    { properties: { type: { const: 'a.b' }, v: { const: 1 }, data: { $ref: '#/$defs/Data' } } },
  ],
};
const EVENTS = {
  EventEnvelope: ENVELOPE,
  Data: { type: 'object', properties: { x: { type: 'string' } } },
  FirstEvent: EVENT,
};

const API = { openapi: '3.1.1', info: { title: 'Test', version: '1' }, paths: {} };

function load($defs: object, otherDefs: object = {}, paths: object = {}) {
  write('openapi/openapi.json', JSON.stringify({ ...API, paths }));
  write('schemas/a.schema.json', JSON.stringify({ $defs }));
  write('schemas/b.schema.json', JSON.stringify({ $defs: otherDefs }));
  return loadContract(root);
}

it('merges the files and expands the events', () => {
  const { document, events } = load({ First: { $ref: 'b.schema.json#/$defs/Data' } }, EVENTS);
  expect(events).toEqual([{ schemaName: 'FirstEvent', type: 'a.b' }]);
  expect(document.components.schemas).toMatchObject({
    First: { $ref: '#/components/schemas/Data' },
    FirstEvent: {
      required: ['type'],
      properties: { type: { const: 'a.b' }, data: { $ref: '#/components/schemas/Data' } },
    },
    KnownEvent: { oneOf: [{ $ref: '#/components/schemas/FirstEvent' }] },
  });
});

const param = (schema: object) => ({ name: 'a', in: 'query', schema });
const DATA = { $ref: '#/$defs/Data' };
const event = (change: object) => ({
  ...EVENTS,
  FirstEvent: { allOf: [EVENT.allOf[0], { ...EVENT.allOf[1], ...change }] },
});
const NULL = { type: 'null' };
const TEXT = { type: 'string' };
const field = (x: object) => ({ First: { type: 'object', required: ['x'], properties: { x } } });

it.each<[string, object, RegExp]>([
  ['a broken reference', field({ $ref: '#/$defs/Missing' }), /properties\/x: broken reference/],
  ['a float', field({ type: 'number' }), /float/],
  ['a float that may be null', field({ type: ['number', 'null'] }), /float/],
  ['an integer without a size', field({ type: 'integer' }), /int32 or int64/],
  ['an integer of an unknown size', field({ type: ['integer', 'null'], format: 'x' }), /int32/],
  ['anyOf', field({ anyOf: [TEXT, NULL] }), /no unions/],
  ['two types', field({ type: ['string', 'boolean'] }), /no unions/],
  ['oneOf with two schemas', field({ oneOf: [TEXT, TEXT] }), /no unions/],
  ['oneOf with two schemas and null', field({ oneOf: [TEXT, TEXT, NULL] }), /no unions/],
  ['a closed object', field({ type: 'object', additionalProperties: false }), /closed object/],
  ['a closed allOf', field({ allOf: [], unevaluatedProperties: false }), /closed object/],
  [
    'a required field that may be null',
    field({ type: ['string', 'null'] }),
    /x may not be required/,
  ],
  ['a required field with oneOf null', field({ oneOf: [TEXT, NULL] }), /x may not be required/],
  [
    'a required reference to a schema that may be null',
    { ...field({ $ref: '#/$defs/Nullable' }), Nullable: { oneOf: [TEXT, NULL] } },
    /x may not be required/,
  ],
  ['a required field in allOf', field({ allOf: [{ type: ['string', 'null'] }] }), /x may not be/],
  ['a required field that does not exist', { First: { required: ['x'] } }, /not in properties/],
  ['allOf of two references', { ...EVENTS, First: { allOf: [DATA, DATA] } }, /part of allOf/],
  ['an integer enum', field({ type: 'integer', format: 'int32', enum: [1] }), /must be strings/],
  [
    'a map with fixed properties',
    { First: { properties: { x: TEXT }, additionalProperties: TEXT } },
    /extra entries/,
  ],
  ['the format time', field({ type: 'string', format: 'time' }), /format time/],
  ['a misspelled format', field({ type: 'string', format: 'date-tiem' }), /format date-tiem/],
  ['an acronym in capitals', { QRCode: TEXT }, /write QrCode/],
  ['an event without an envelope', { ...EVENTS, SecondEvent: TEXT }, /SecondEvent must be/],
  [
    'an event with v 2',
    JSON.parse(JSON.stringify(EVENTS).replace('"const":1', '"const":2')) as object,
    /FirstEvent must be/,
  ],
  ['an event with a required field', event({ required: ['branchId'] }), /branchId is required/],
  ['an event with an extra keyword', event({ type: 'object' }), /FirstEvent must be/],
  [
    'an event with an extra field',
    event({ properties: { ...EVENT.allOf[1]?.properties, branchId: TEXT } }),
    /FirstEvent must be/,
  ],
  [
    'an event with a third part',
    { ...EVENTS, FirstEvent: { allOf: [...EVENT.allOf, { properties: {} }] } },
    /FirstEvent must be/,
  ],
  ['an envelope under another name', { ...EVENTS, SecondMessage: EVENT }, /name ends in Event/],
  ['two events with one type', { ...EVENTS, SecondEvent: EVENT }, /same type/],
])('refuses %s', (_, defs, message) => {
  expect(() => load(defs)).toThrow(message);
});

it('closes a request object but never a response or an event', () => {
  const closed = {
    type: 'object',
    properties: { x: { type: 'string' } },
    additionalProperties: false,
  };
  expect(() => load({ FirstRequest: closed, SecondInput: closed })).not.toThrow();
  expect(() => load({ First: closed })).toThrow(/closed object/);
  expect(() => load({ FirstRequest: { type: 'object', properties: { y: closed } } })).toThrow(
    /closed object/,
  );
});

it('refuses a response or an event object that has no declared properties', () => {
  const free = { type: 'object', description: 'anything' };
  const response = (schema: object) => ({
    '/a': {
      get: {
        operationId: 'a',
        'x-any-operator': true,
        security: [{ B: [] }],
        responses: {
          200: { description: 'ok', content: { 'application/json': { schema } } },
          401: { description: 'x' },
          403: { description: 'x' },
          default: { description: 'x' },
        },
      },
    },
  });
  expect(() => load({ Out: free }, {}, response({ $ref: '#/$defs/Out' }))).toThrow(
    /secrets: Out\./,
  );
  expect(() =>
    load(
      { Out: { type: 'object', properties: { a: free } } },
      {},
      response({ $ref: '#/$defs/Out' }),
    ),
  ).toThrow(/secrets: Out\.a\./);
  expect(() =>
    load(
      { Out: { type: 'object', properties: { a: { type: 'string' } } } },
      {},
      response({ $ref: '#/$defs/Out' }),
    ),
  ).not.toThrow();
});

it('refuses a name that two files define', () => {
  expect(() => load({ First: {} }, { First: {} })).toThrow(/First is defined twice/);
});

it('keeps a field with a default optional in TypeScript', async () => {
  const { document } = load({
    First: { type: 'object', properties: { x: { type: 'string', default: 'a' } } },
  });
  expect(await generateTypeScript(document)).toContain('x?: string');
});

it.each([
  ['respnses', { get: { operationId: 'a', responses: {}, respnses: {} } }],
  ['minLenght', { get: { responses: {}, parameters: [param({ type: 'string', minLenght: 1 })] } }],
])('refuses the misspelled %s in an operation', async (word, operation) => {
  const { document } = load({});
  await expect(
    generateTypeScript({ ...document, paths: { '/a': operation } as JsonObject }),
  ).rejects.toThrow(word);
});

it('also checks the schemas inside openapi.json', () => {
  const paths = { '/a': { get: { parameters: [param({ type: 'string', format: 'time' })] } } };
  expect(() => load({}, {}, paths)).toThrow(/^#\/paths.*format time/);
});

it('allows a plain map and keeps the description of an event', () => {
  const { document } = load({
    ...EVENTS,
    First: { type: 'object', additionalProperties: { type: 'string' } },
    FirstEvent: { ...EVENT, description: 'Mine' },
  });
  expect(document.components.schemas.FirstEvent).toMatchObject({ description: 'Mine' });
});

// generate.ts removes both on purpose; C# would re-send unknown fields and accept integer enums.
it('leaves extension data and enum attributes out of the C# types', () => {
  const file = '../csharp/Club.Contracts/Generated/Contracts.g.cs';
  const code = fs.readFileSync(path.join(import.meta.dirname, file), 'utf8');
  expect(code).toContain('enum HealthStatusStatus');
  expect(code).not.toMatch(/JsonExtensionData|JsonStringEnumConverter/);
});
