import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureLogger } from '../../test/helpers.js';
import { WorkerService } from './worker.service.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('keeps a timer while it runs and leaves none after it stops', () => {
  const { logger, capture } = captureLogger();
  const worker = new WorkerService(logger);
  worker.onApplicationBootstrap();
  expect(vi.getTimerCount()).toBe(1);
  worker.onModuleDestroy();
  expect(vi.getTimerCount()).toBe(0);
  expect(capture.lines.map((l) => l.msg)).toEqual(['worker started', 'worker stopping']);
});
