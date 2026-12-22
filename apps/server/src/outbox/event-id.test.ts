import { describe, expect, it } from 'vitest';
import { newUuidV7 } from './event-id.js';

describe('newUuidV7', () => {
  it('has version 7, variant 10 and the time in the first 48 bits', () => {
    const at = Date.UTC(2026, 11, 22, 8, 0, 0);
    const id = newUuidV7(at, Buffer.alloc(10, 0xff));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(Number.parseInt(id.replace('-', '').slice(0, 12), 16)).toBe(at);
  });

  it('sorts by time and is different each time', () => {
    const early = newUuidV7(1_000_000_000_000);
    const late = newUuidV7(1_000_000_000_001);
    expect(early < late).toBe(true);
    expect(newUuidV7()).not.toBe(newUuidV7());
  });
});
