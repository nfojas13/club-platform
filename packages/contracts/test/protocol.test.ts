// The messages of PCs (discovery, device routes, host socket) and their examples (P2-01, P2-02).
// The C# tests read the same files.
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { loadContract, type JsonObject } from '../scripts/sources.ts';
import { DEVICE_PROTOCOL, HOST_SOCKET_CLOSE, HOST_SOCKET_LIMITS } from '../src/index.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const EXAMPLES = path.join(ROOT, 'examples/protocol');
const { document } = loadContract(ROOT);
const schemas = document.components.schemas as Record<string, JsonObject>;

const ajv = new Ajv2020({ strict: true, allowUnionTypes: true });
addFormats.default(ajv);
ajv.addVocabulary(Object.keys(document));
ajv.addSchema(document, 'api');
const isValid = (schema: string, value: unknown) =>
  ajv.getSchema(`api#/components/schemas/${schema}`)!(value) as boolean;
const example = (file: string) =>
  JSON.parse(fs.readFileSync(path.join(EXAMPLES, file), 'utf8')) as Record<string, unknown>;

const files = fs.readdirSync(EXAMPLES).filter((file) => file !== 'proof-vector.json');

it.each(files)('the example %s is valid', (file) => {
  const schema = file.split('.')[0]!;
  expect(isValid(schema, example(file))).toBe(true);
  if (schema.endsWith('Event')) expect(isValid('KnownEvent', example(file))).toBe(true);
});

it.each(files.filter((file) => file.includes('Request')))('%s refuses unknown fields', (file) => {
  const schema = file.split('.')[0]!;
  expect(isValid(schema, { ...example(file), extra: 1 })).toBe(false);
});

describe('written forms (ADR 0023)', () => {
  it.each(['3c:7c:3f:1a:2b:4c', '00:00:00:00:00:00'])('accepts the MAC address %s', (mac) => {
    expect(isValid('MacAddress', mac)).toBe(true);
  });

  it.each(['3C:7C:3F:1A:2B:4C', '3c-7c-3f-1a-2b-4c', '3c7c3f1a2b4c', '3c:7c:3f:1a:2b'])(
    'refuses the MAC address %s',
    (mac) => {
      expect(isValid('MacAddress', mac)).toBe(false);
    },
  );

  it('the proof example follows the written rule', () => {
    const vector = example('proof-vector.json') as Record<string, string>;
    const keyBytes = Buffer.from(vector.setupKey!, 'base64url');
    const hash = createHash('sha256').update(keyBytes).digest();
    const keyId = createHash('sha256').update(hash).digest('hex').slice(0, 16);
    const message = `${DEVICE_PROTOCOL.proofContext}\n${vector.nonce}\n${keyId}`;

    expect(keyBytes).toHaveLength(32);
    expect(keyId).toBe(vector.keyId);
    expect(createHmac('sha256', hash).update(message).digest('base64url')).toBe(vector.proof);
    expect(isValid('SetupCodeText', vector.setupCode)).toBe(true);
  });

  it('a discovery datagram fits', () => {
    for (const file of ['DiscoveryQuestion.json', 'DiscoveryAnswer.json']) {
      expect(JSON.stringify(example(file)).length).toBeLessThanOrEqual(
        DEVICE_PROTOCOL.maxDiscoveryBytes,
      );
    }
  });

  it('the largest log message fits in maxMessageBytes', () => {
    const entry = { level: 'warning', message: '\u{20000}'.repeat(500), secondsAgo: 86400 };
    const largest = { type: 'log', entries: Array(10).fill(entry) };
    expect(isValid('HostLogRequest', largest)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(largest))).toBeLessThan(
      HOST_SOCKET_LIMITS.maxMessageBytes,
    );
  });

  it('C# repeats the same values', () => {
    const code = fs.readFileSync(
      path.join(ROOT, 'csharp/Club.Contracts/DeviceProtocol.cs'),
      'utf8',
    );
    for (const value of [
      DEVICE_PROTOCOL.discoveryPort,
      DEVICE_PROTOCOL.maxDiscoveryBytes,
      `"${DEVICE_PROTOCOL.proofContext}"`,
      HOST_SOCKET_LIMITS.maxMessageBytes,
      HOST_SOCKET_CLOSE.duplicateDevice,
      HOST_SOCKET_CLOSE.deviceRefused,
      HOST_SOCKET_CLOSE.clientTooOld,
    ]) {
      expect(code).toContain(`= ${value};`);
    }
  });
});

it('lists of values that PCs read do not change within v1 (ADR 0027)', () => {
  expect(schemas.HostCommandType!.enum).toEqual(['message', 'restart', 'shutdown']);
  expect(schemas.StationLockMode!.enum).toEqual(['follow_image', 'lock_on', 'lock_off']);
  expect(schemas.CustomerKind!.enum).toEqual(['member', 'guest']);
});

describe('device audience', () => {
  const load = Object.entries(document.paths as Record<string, Record<string, JsonObject>>).flatMap(
    ([route, item]) => Object.entries(item).map(([method, op]) => ({ route, method, op })),
  );

  it('is declared on the device and client routes, and nowhere else', () => {
    const device = load
      .filter(({ op }) => op['x-device'] === true)
      .map(({ method, route }) => `${method.toUpperCase()} ${route}`)
      .sort();
    expect(device).toEqual([
      'GET /client/me',
      'GET /devices/me',
      'POST /client/change-password',
      'POST /client/guest',
      'POST /client/login',
      'POST /client/logout',
      'POST /client/staff-unlock',
    ]);
    for (const { route, op } of load) {
      const accepts = JSON.stringify(op.security).includes('DeviceBearer');
      expect(accepts, route).toBe(op['x-device'] === true);
    }
  });
});
