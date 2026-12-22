import { describe, expect, it } from 'vitest';
import { QueueFullError, Semaphore } from './semaphore.js';

const gate = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
};

describe('Semaphore', () => {
  it('never runs more than the limit at once and keeps the order', async () => {
    const semaphore = new Semaphore(2, 10);
    let running = 0;
    let peak = 0;
    const order: number[] = [];
    const gates = Array.from({ length: 5 }, gate);
    const tasks = gates.map((g, i) =>
      semaphore.run(async () => {
        running++;
        peak = Math.max(peak, running);
        order.push(i);
        await g.promise;
        running--;
      }),
    );
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual([0, 1]);
    gates.forEach((g) => g.open());
    await Promise.all(tasks);
    expect(peak).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4]);
    expect(semaphore.inFlight).toBe(0);
  });

  it('refuses when too many wait, and recovers', async () => {
    const semaphore = new Semaphore(1, 1);
    const g = gate();
    const first = semaphore.run(() => g.promise);
    const second = semaphore.run(() => Promise.resolve('second'));
    await expect(semaphore.run(() => Promise.resolve('third'))).rejects.toBeInstanceOf(
      QueueFullError,
    );
    g.open();
    await first;
    await expect(second).resolves.toBe('second');
    await expect(semaphore.run(() => Promise.resolve('again'))).resolves.toBe('again');
  });

  it('gives the slot back when a task throws', async () => {
    const semaphore = new Semaphore(1, 0);
    await expect(semaphore.run(() => Promise.reject(new Error('x')))).rejects.toThrow('x');
    await expect(semaphore.run(() => Promise.resolve(1))).resolves.toBe(1);
  });
});
