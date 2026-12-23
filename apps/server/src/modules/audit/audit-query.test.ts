import { describe, expect, it } from 'vitest';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ProblemException } from '../../common/errors/problem.js';
import { decodeCursor, encodeCursor } from './audit-cursor.js';
import { auditListQuerySchema, isRealUtcTimestamp } from './audit-query.js';

const pipe = new ZodValidationPipe(auditListQuerySchema);
const id = '0197c0a8-0000-7000-8000-000000000001';

describe('isRealUtcTimestamp', () => {
  it.each(['2026-12-22T10:00:00Z', '2026-12-22T10:00:00.123456Z', '2024-02-29T00:00:00Z'])(
    'accepts %s',
    (v) => expect(isRealUtcTimestamp(v)).toBe(true),
  );
  it.each([
    '2026-02-30T00:00:00Z',
    '2026-12-22T24:00:00Z',
    '2026-12-22T10:00:00+08:00',
    '2026-12-22T10:00:00',
    '2026-12-22T10:00:00.1234567Z',
    '0000-01-01T00:00:00Z',
    '2026-13-01T00:00:00Z',
  ])('refuses %s', (v) => expect(isRealUtcTimestamp(v)).toBe(false));
});

describe('audit list query', () => {
  it('reads limit as a number and keeps the filters', () => {
    expect(pipe.transform({ limit: '25', branchId: id, action: 'operator.disabled' })).toEqual({
      limit: 25,
      branchId: id,
      action: 'operator.disabled',
    });
  });
  it.each([
    { limit: '0' },
    { limit: '201' },
    { limit: '1e2' },
    { limit: ['1', '2'] },
    { branchId: 'nope' },
    { entityId: id.toUpperCase() },
    { entityType: 'Operator' },
    { from: '2026-12-22' },
    { from: '2026-12-22T10:00:00Z', to: '2026-12-22T10:00:00Z' },
    { from: '2026-12-23T10:00:00Z', to: '2026-12-22T10:00:00Z' },
    { from: '2026-12-22T10:00:00.000002Z', to: '2026-12-22T10:00:00.000001Z' },
    { from: '2026-12-22T10:00:00.5Z', to: '2026-12-22T10:00:00.500000Z' },
    { surprise: '1' },
    { cursor: '' },
  ])('refuses %j with a 400', (query) => {
    expect(() => pipe.transform(query)).toThrow(ProblemException);
  });
});

it('accepts a range of one microsecond', () => {
  expect(() =>
    pipe.transform({ from: '2026-12-22T10:00:00.000001Z', to: '2026-12-22T10:00:00.000002Z' }),
  ).not.toThrow();
});

describe('cursor', () => {
  const position = { occurredAt: '2026-12-22T10:00:00.123456Z', id };

  it('round-trips and is URL-safe', () => {
    const text = encodeCursor(position);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(text)).toEqual(position);
  });
  it.each([
    'not base64!',
    Buffer.from('{"t":"x"}').toString('base64url'),
    Buffer.from('[]').toString('base64url'),
    Buffer.from('{"t":"2026-02-30T00:00:00.000000Z","i":"' + id + '"}').toString('base64url'),
    Buffer.from(JSON.stringify({ t: position.occurredAt, i: id, extra: 1 })).toString('base64url'),
    Buffer.from(JSON.stringify({ t: '2026-12-22T10:00:00.1Z', i: id })).toString('base64url'),
    'a'.repeat(600),
  ])('refuses %s with a 400 on /cursor', (text) => {
    try {
      decodeCursor(text);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ProblemException);
      expect((err as ProblemException).getStatus()).toBe(400);
      expect((err as ProblemException).errors).toEqual([
        { pointer: '/cursor', code: 'invalid_value' },
      ]);
    }
  });
});
