import { describe, expect, it } from 'vitest';
import { uuidv7 } from './uuid7.js';

describe('uuidv7', () => {
  it('has version 7, variant 10 and the time in the first 48 bits', () => {
    const id = uuidv7(0x0123456789ab, Buffer.alloc(10, 0xff));
    expect(id).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(id.slice(0, 13)).toBe('01234567-89ab');
    expect(id[14]).toBe('7');
    expect(id[19]).toMatch(/[89ab]/);
  });
  it('sorts by time', () => {
    expect(uuidv7(1000) < uuidv7(1001)).toBe(true);
  });
  it('refuses a time outside 48 bits and too little randomness', () => {
    expect(() => uuidv7(-1)).toThrow(RangeError);
    expect(() => uuidv7(2 ** 48)).toThrow(RangeError);
    expect(() => uuidv7(1.5)).toThrow(RangeError);
    expect(() => uuidv7(1, Buffer.alloc(3))).toThrow(RangeError);
  });
});
