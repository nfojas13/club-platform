import { describe, expect, it } from 'vitest';
import { ProblemException } from '../../common/errors/problem.js';
import { decodeSessionCursor, encodeSessionCursor } from './session-cursor.js';

const cursor = {
  createdAt: '2026-12-22T10:00:00.123456Z',
  id: '0b8f1e3a-5c2d-4e6f-8a9b-1c2d3e4f5a6b',
};

describe('session cursor', () => {
  it('round-trips', () => {
    expect(decodeSessionCursor(encodeSessionCursor(cursor))).toEqual(cursor);
  });

  it.each([
    'not base64 json',
    Buffer.from('[]').toString('base64url'),
    Buffer.from('{"c":"x","i":"y"}').toString('base64url'),
    Buffer.from(JSON.stringify({ c: cursor.createdAt, i: "x'; DROP TABLE" })).toString('base64url'),
  ])('answers 400 for a cursor that was not made here: %s', (value) => {
    expect(() => decodeSessionCursor(value)).toThrow(ProblemException);
  });
});
