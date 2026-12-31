import { describe, expect, it } from 'vitest';
import { mayResume, observeAvailability, silentLongEnough } from './lost-connection.js';

describe('observeAvailability', () => {
  const first = observeAvailability(undefined, 1_000, 50_000, 15_000);

  it('starts at the first observation', () => {
    expect(first).toEqual({ since: 1_000, lastMs: 1_000, lastDbMs: 50_000 });
  });

  it('keeps the start while there is no gap', () => {
    expect(observeAvailability(first, 16_000, 65_000, 15_000).since).toBe(1_000);
  });

  it('starts again after a gap of either clock', () => {
    expect(observeAvailability(first, 16_001, 50_000, 15_000).since).toBe(16_001);
    expect(observeAvailability(first, 2_000, 65_001, 15_000).since).toBe(2_000);
  });

  it('is not moved by a database clock that steps back', () => {
    expect(observeAvailability(first, 2_000, 10_000, 15_000).since).toBe(1_000);
  });
});

describe('silentLongEnough', () => {
  it('rule-11 needs both the silence and the listening', () => {
    expect(silentLongEnough(180_000, 180_000, 180_000)).toBe(true);
    expect(silentLongEnough(179_999, 500_000, 180_000)).toBe(false);
    expect(silentLongEnough(500_000, 179_999, 180_000)).toBe(false);
  });
});

describe('mayResume', () => {
  it('refuses only past the limit', () => {
    expect(mayResume(900_000, 900_000)).toBe(true);
    expect(mayResume(900_001, 900_000)).toBe(false);
  });
});
