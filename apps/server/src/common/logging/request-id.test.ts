import { describe, expect, it } from 'vitest';
import { resolveRequestId } from './request-id.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('resolveRequestId', () => {
  it('keeps a plain value from the client', () => {
    expect(resolveRequestId('abc-123_DEF.456')).toBe('abc-123_DEF.456');
  });

  it.each([
    ['a trailing LF', 'valid-request-id\n'],
    ['a trailing CRLF', 'valid-request-id\r\n'],
    ['an embedded LF', 'valid-request\nid-1234'],
    ['an embedded CRLF', 'valid-request\r\nX-Injected: 1'],
    ['a leading CR', '\rvalid-request-id'],
    ['a space', 'valid request id'],
    ['too short', 'abc'],
    ['too long', 'a'.repeat(129)],
    ['non-ASCII', 'vàlid-request-id'],
  ])('replaces a value with %s by a new UUID', (_name, value) => {
    expect(resolveRequestId(value)).toMatch(UUID);
  });

  it('makes a UUID when there is no value, and a different one each time', () => {
    const a = resolveRequestId(undefined);
    expect(a).toMatch(UUID);
    expect(resolveRequestId(undefined)).not.toBe(a);
  });
});
