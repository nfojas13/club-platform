import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureLogger } from '../../test/helpers.js';
import { installShutdown, type ProcessLike } from './shutdown.js';

class FakeProcess extends EventEmitter implements ProcessLike {
  readonly exits: number[] = [];
  exit(code: number): void {
    this.exits.push(code);
  }
}

function setup(
  close: () => Promise<void>,
  timeoutMs = 5000,
  extra: { beforeClose?: () => void; graceMs?: number } = {},
) {
  const proc = new FakeProcess();
  const { logger, capture } = captureLogger();
  installShutdown({ close, timeoutMs, logger, proc, ...extra });
  return { proc, capture };
}

const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('installShutdown', () => {
  it.each(['SIGTERM', 'SIGINT'] as const)('closes once on %s and exits 0', async (signal) => {
    const close = vi.fn(() => Promise.resolve());
    const { proc, capture } = setup(close);
    proc.emit(signal);
    await settle();
    expect(close).toHaveBeenCalledTimes(1);
    expect(proc.exits).toEqual([0]);
    expect(capture.lines.map((l) => l.msg)).toEqual(['shutdown requested', 'shutdown complete']);
  });

  it('waits for close to finish before exiting', async () => {
    let finish: () => void = () => undefined;
    const { proc } = setup(() => new Promise<void>((resolve) => (finish = resolve)));
    proc.emit('SIGTERM');
    await settle();
    expect(proc.exits).toEqual([]);
    finish();
    await settle();
    expect(proc.exits).toEqual([0]);
  });

  it('exits 1 when close fails, with the error logged', async () => {
    const { proc, capture } = setup(() => Promise.reject(new Error('close failed')));
    proc.emit('SIGTERM');
    await settle();
    expect(proc.exits).toEqual([1]);
    expect(capture.lines.at(-1)).toMatchObject({ msg: 'shutdown failed', level: 'error' });
  });

  it('exits 1 when close takes longer than the timeout', async () => {
    const { proc, capture } = setup(() => new Promise<void>(() => undefined), 3000);
    proc.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(2999);
    expect(proc.exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(proc.exits).toEqual([1]);
    expect(capture.lines.at(-1)).toMatchObject({ msg: 'shutdown timed out' });
  });

  it.each(['SIGTERM', 'SIGINT'] as const)(
    'a second %s while stopping ends the process at once',
    (signal) => {
      const close = vi.fn(() => new Promise<void>(() => undefined));
      const { proc } = setup(close);
      proc.emit(signal);
      proc.emit(signal);
      expect(close).toHaveBeenCalledTimes(1);
      expect(proc.exits).toEqual([1]);
    },
  );

  it('runs beforeClose at the signal and closes only after the grace period', async () => {
    const order: string[] = [];
    const { proc } = setup(
      () => {
        order.push('close');
        return Promise.resolve();
      },
      5000,
      {
        beforeClose: () => order.push('beforeClose'),
        graceMs: 1000,
      },
    );
    proc.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(999);
    expect(order).toEqual(['beforeClose']);
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(['beforeClose', 'close']);
    expect(proc.exits).toEqual([0]);
  });

  it('counts the grace period in the timeout', async () => {
    const { proc } = setup(() => Promise.resolve(), 1500, { graceMs: 5000 });
    proc.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(1500);
    expect(proc.exits).toEqual([1]);
  });
});
