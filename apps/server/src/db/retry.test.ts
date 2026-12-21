import { describe, expect, it } from 'vitest';
import { backoffDelayMs, retryableSqlState } from './retry.js';

describe('retryableSqlState', () => {
  it('accepts deadlocks and serialization failures only', () => {
    expect(retryableSqlState({ code: '40P01' })).toBe('40P01');
    expect(retryableSqlState({ code: '40001' })).toBe('40001');
    for (const code of ['23505', '55P03', '57014', '40000', '08006', 40001, undefined]) {
      expect(retryableSqlState({ code })).toBeUndefined();
    }
    expect(retryableSqlState(new Error('deadlock detected'))).toBeUndefined();
    expect(retryableSqlState(null)).toBeUndefined();
    expect(retryableSqlState('40001')).toBeUndefined();
  });
});

describe('backoffDelayMs', () => {
  it('grows with the attempt, is random below the ceiling, and is capped', () => {
    expect(backoffDelayMs(1, () => 0.999)).toBe(24);
    expect(backoffDelayMs(2, () => 0.999)).toBe(49);
    expect(backoffDelayMs(3, () => 0.5)).toBe(50);
    expect(backoffDelayMs(30, () => 0.999999)).toBeLessThan(1000);
    expect(backoffDelayMs(30, () => 0.5)).toBe(500);
  });

  it('can be zero and never negative', () => {
    expect(backoffDelayMs(1, () => 0)).toBe(0);
    expect(backoffDelayMs(0, () => 0.5)).toBeGreaterThanOrEqual(0);
  });
});

describe('retryableSqlState with wrapped errors', () => {
  it('finds the SQLSTATE in the cause that Drizzle keeps', () => {
    const wrapped = Object.assign(new Error('Failed query'), { cause: { code: '40P01' } });
    expect(retryableSqlState(wrapped)).toBe('40P01');
    expect(retryableSqlState({ cause: { cause: { code: '40001' } } })).toBe('40001');
    expect(retryableSqlState({ cause: { code: '23505' } })).toBeUndefined();
  });

  it('stops at a cause that points to itself', () => {
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    expect(retryableSqlState(loop)).toBeUndefined();
  });
});
