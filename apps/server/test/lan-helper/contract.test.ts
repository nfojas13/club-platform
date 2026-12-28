/**
 * P2-37: the LAN helper against the discovery messages as the contract writes them
 * (packages/contracts/schemas/places.schema.json). The schema is the oracle, so a change to it that
 * the helper does not follow fails here.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { DEVICE_PROTOCOL } from '@club/contracts';
import { discoveryAnswer, readDiscoveryQuestion } from '../../src/lan-helper/discovery.js';

const places = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL('../../../../packages/contracts/schemas/places.schema.json', import.meta.url),
    ),
    'utf8',
  ),
) as { $defs: Record<string, object> };

const ajv = new Ajv2020({ strict: false, validateFormats: false });
const validator = (name: string) =>
  ajv.compile({ $defs: places.$defs, $ref: `#/$defs/${name}` } as object);
const isQuestion = validator('DiscoveryQuestion');
const isAnswer = validator('DiscoveryAnswer');

/** A small seeded generator (mulberry32): the same cases on every run. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

const ALPHABET = 'ABCxyz019_-+/= .é';
const nonceOf = (next: ReturnType<typeof random>): string =>
  Array.from({ length: 18 + next(30) }, () =>
    next(12) === 0 ? ALPHABET[next(ALPHABET.length)] : 'aZ0_-'[next(5)],
  ).join('');

/** What the contract says about a datagram: at most 200 bytes of one question object. */
function expectedNonce(datagram: Buffer): string | undefined {
  if (datagram.length > 200) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(datagram));
  } catch {
    return undefined;
  }
  return isQuestion(value) ? (value as { nonce: string }).nonce : undefined;
}

describe('discovery messages against the contract', () => {
  it('accepts exactly the questions the schema accepts, for generated objects', () => {
    const next = random(37);
    const pick = <T>(values: readonly T[]): T => values[next(values.length)]!;
    let accepted = 0;
    for (let i = 0; i < 5000; i += 1) {
      const object: Record<string, unknown> = {};
      if (next(10) > 0) object.club = next(5) > 0 ? 'discover' : pick(['server', '', 1, null]);
      if (next(10) > 0) object.v = next(5) > 0 ? 1 : pick([0, 2, 1.5, '1', true, null]);
      if (next(10) > 0) object.nonce = next(8) > 0 ? nonceOf(next) : pick([7, null, {}, ['a']]);
      if (next(6) === 0) object.later = 'x'.repeat(next(200));
      const datagram = Buffer.from(JSON.stringify(object));
      const expected = expectedNonce(datagram);
      if (expected !== undefined) accepted += 1;
      expect(readDiscoveryQuestion(datagram), datagram.toString()).toBe(expected);
    }
    // The generator has to reach both sides, or the property says nothing.
    expect(accepted).toBeGreaterThan(500);
    expect(accepted).toBeLessThan(4500);
  });

  it('never throws and follows the schema for damaged datagrams', () => {
    const next = random(2025);
    const good = Buffer.from(
      JSON.stringify({ club: 'discover', v: 1, nonce: 'abcdefghijklmnopqrstuv' }),
    );
    for (let i = 0; i < 5000; i += 1) {
      let datagram = Buffer.from(good);
      for (let change = 1 + next(3); change > 0; change -= 1) {
        const at = next(datagram.length + 1);
        const byte = Buffer.from([next(256)]);
        const skip = next(3); // 0 inserts, 1 replaces, 2 and more cut
        datagram = Buffer.concat([
          datagram.subarray(0, at),
          skip === 2 ? Buffer.alloc(0) : byte,
          datagram.subarray(at + skip),
        ]);
      }
      expect(readDiscoveryQuestion(datagram), datagram.toString('hex')).toBe(
        expectedNonce(datagram),
      );
    }
  });

  it('counts the 200 bytes of the limit in bytes, not in characters', () => {
    const text = JSON.stringify({
      club: 'discover',
      v: 1,
      nonce: 'abcdefghijklmnopqrstuv',
      later: 'é'.repeat(80),
    });
    expect(text.length).toBeLessThanOrEqual(DEVICE_PROTOCOL.maxDiscoveryBytes);
    expect(Buffer.byteLength(text)).toBeGreaterThan(DEVICE_PROTOCOL.maxDiscoveryBytes);
    expect(readDiscoveryQuestion(Buffer.from(text))).toBeUndefined();
  });

  it.each([
    [22, 1],
    [43, 443],
    [43, 65535],
  ])('writes an answer the schema accepts (nonce of %i, port %i)', (length, port) => {
    const nonce = 'n'.repeat(length);
    const answer = discoveryAnswer(nonce, port);
    const value = JSON.parse(answer.toString('utf8')) as unknown;
    expect(isAnswer(value), ajv.errorsText(isAnswer.errors)).toBe(true);
    expect(value).toEqual({ club: 'server', v: 1, nonce, port });
    // An answer is never a question, so two helpers cannot keep answering each other.
    expect(readDiscoveryQuestion(answer)).toBeUndefined();
  });
});
