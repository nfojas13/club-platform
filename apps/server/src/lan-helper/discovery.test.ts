import { DEVICE_PROTOCOL } from '@club/contracts';
import { describe, expect, it } from 'vitest';
import { discoveryAnswer, readDiscoveryQuestion } from './discovery.js';

const NONCE = 'AAAAAAAAAAAAAAAAAAAAAA';
const question = (over: Record<string, unknown> = {}): Buffer =>
  Buffer.from(JSON.stringify({ club: 'discover', v: 1, nonce: NONCE, ...over }));

describe('readDiscoveryQuestion', () => {
  it('reads the nonce, of the shortest and the longest length', () => {
    expect(readDiscoveryQuestion(question())).toBe(NONCE);
    const long = 'a_-9'.repeat(10) + 'xyz';
    expect(readDiscoveryQuestion(question({ nonce: long }))).toBe(long);
  });

  it('ignores a field it does not know', () => {
    expect(readDiscoveryQuestion(question({ later: true }))).toBe(NONCE);
  });

  it.each([
    ['nothing', Buffer.alloc(0)],
    ['text that is not JSON', Buffer.from('discover')],
    ['cut off JSON', question().subarray(0, 20)],
    ['two objects', Buffer.concat([question(), question()])],
    ['a byte order mark', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), question()])],
    ['bytes that are not UTF-8', Buffer.concat([question(), Buffer.from([0xff])])],
    ['null', Buffer.from('null')],
    ['a number', Buffer.from('1')],
    ['an array', Buffer.from('["discover",1]')],
    ['an answer', discoveryAnswer(NONCE, 443)],
    ['another club value', question({ club: 'Discover' })],
    ['another version', question({ v: 2 })],
    ['the version as text', question({ v: '1' })],
    ['no nonce', question({ nonce: undefined })],
    ['a short nonce', question({ nonce: 'A'.repeat(21) })],
    ['a long nonce', question({ nonce: 'A'.repeat(44) })],
    ['a nonce with other characters', question({ nonce: `${'A'.repeat(21)}+` })],
    ['a nonce that is not text', question({ nonce: [NONCE] })],
  ])('ignores %s', (_name, datagram) => {
    expect(readDiscoveryQuestion(datagram)).toBeUndefined();
  });

  it('takes a datagram of the largest size and no larger one', () => {
    const padded = (size: number): Buffer =>
      Buffer.concat([question(), Buffer.alloc(size - question().length, ' ')]);
    expect(readDiscoveryQuestion(padded(DEVICE_PROTOCOL.maxDiscoveryBytes))).toBe(NONCE);
    expect(readDiscoveryQuestion(padded(DEVICE_PROTOCOL.maxDiscoveryBytes + 1))).toBeUndefined();
  });
});

describe('discoveryAnswer', () => {
  it('echoes the nonce with the HTTPS port and nothing else', () => {
    expect(JSON.parse(discoveryAnswer(NONCE, 8443).toString())).toEqual({
      club: 'server',
      v: 1,
      nonce: NONCE,
      port: 8443,
    });
  });

  it('fits the largest datagram of the protocol', () => {
    expect(discoveryAnswer('A'.repeat(43), 65535).length).toBeLessThanOrEqual(
      DEVICE_PROTOCOL.maxDiscoveryBytes,
    );
  });
});
