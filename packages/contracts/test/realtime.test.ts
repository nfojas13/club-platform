// The messages of the manager socket and their examples.
import fs from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { expect, it } from 'vitest';
import { loadContract } from '../scripts/sources.ts';
import { SOCKET_LIMITS } from '../src/index.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXAMPLES = path.join(ROOT, 'examples/realtime');
const { document } = loadContract(ROOT);

const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
addFormats.default(ajv);
ajv.addVocabulary(Object.keys(document));
ajv.addSchema(document, 'api');

const isValid = (schema: string, value: unknown) =>
  ajv.getSchema(`api#/components/schemas/${schema}`)!(value) as boolean;
const example = (file: string) =>
  JSON.parse(fs.readFileSync(path.join(EXAMPLES, file), 'utf8')) as Record<string, unknown>;

it.each(fs.readdirSync(EXAMPLES))('the example %s is valid', (file) => {
  const schema = file.split('.')[0]!;
  expect(isValid(schema, example(file))).toBe(true);
  if (schema.endsWith('Event')) expect(isValid('KnownEvent', example(file))).toBe(true);
});

it.each(['AuthenticateRequest', 'SubscribeRequest', 'HeartbeatRequest'])(
  '%s refuses unknown fields',
  (schema) => {
    expect(isValid(schema, { ...example(`${schema}.json`), extra: 1 })).toBe(false);
  },
);

it('allows exactly maxTopics topics', () => {
  const request = example('SubscribeRequest.json');
  const topics = (count: number) => ({ ...request, topics: Array(count).fill('branch:x') });
  expect(isValid('SubscribeRequest', topics(SOCKET_LIMITS.maxTopics))).toBe(true);
  expect(isValid('SubscribeRequest', topics(SOCKET_LIMITS.maxTopics + 1))).toBe(false);
});

it('the largest subscribe message fits in maxMessageBytes', () => {
  const largest = {
    ...example('SubscribeRequest.json'),
    topics: Array(SOCKET_LIMITS.maxTopics).fill(`branch:${'0'.repeat(36)}`),
  };
  expect(JSON.stringify(largest).length).toBeLessThan(SOCKET_LIMITS.maxMessageBytes);
});
