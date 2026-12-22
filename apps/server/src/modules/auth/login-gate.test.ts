import { describe, expect, it } from 'vitest';
import { LoginGate } from './login-gate.js';

const hold = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
};

describe('LoginGate', () => {
  it('limits requests in progress per client key and frees the slot once', () => {
    const gate = new LoginGate(2, 100, 2);
    const a = gate.enter('1.1.1.1');
    gate.enter('1.1.1.1');
    expect(() => gate.enter('1.1.1.1')).toThrowError(
      expect.objectContaining({ code: 'rate_limited', retryAfterSeconds: 1 }),
    );
    gate.enter('2.2.2.2');
    a();
    a();
    gate.enter('1.1.1.1');
    expect(() => gate.enter('1.1.1.1')).toThrow();
  });

  it('caps the sleepers of one client, refusing only a client that has failures', async () => {
    const gate = new LoginGate(9, 100, 1);
    const h = hold();
    const first = gate.delay('1.1.1.1', 5000, () => h.promise, true);
    await expect(gate.delay('1.1.1.1', 5000, () => Promise.resolve(), true)).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfterSeconds: 5,
    });
    // Without failures of its own it is served without the delay, never refused.
    expect(await gate.delay('1.1.1.1', 5000, () => Promise.resolve(), false)).toBe(false);
    // Another client has its own slot.
    expect(await gate.delay('2.2.2.2', 5000, () => Promise.resolve(), true)).toBe(true);
    h.open();
    expect(await first).toBe(true);
    expect(await gate.delay('1.1.1.1', 1, () => Promise.resolve(), true)).toBe(true);
  });

  it('with the global cap full, serves a clean client and refuses only one with failures', async () => {
    const gate = new LoginGate(9, 2, 2);
    const h = hold();
    const a = gate.delay('1.1.1.1', 5000, () => h.promise, true);
    const b = gate.delay('2.2.2.2', 5000, () => h.promise, true);
    expect(gate.delayedCount).toBe(2);
    expect(await gate.delay('3.3.3.3', 5000, () => Promise.resolve(), false)).toBe(false);
    await expect(gate.delay('4.4.4.4', 5000, () => Promise.resolve(), true)).rejects.toMatchObject({
      code: 'rate_limited',
    });
    h.open();
    await Promise.all([a, b]);
    expect(gate.delayedCount).toBe(0);
  });
});
