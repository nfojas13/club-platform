import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HealthService } from './health.service.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('HealthService', () => {
  it('is ready with no checks', async () => {
    expect(await new HealthService().readiness()).toEqual({ ready: true, failed: [] });
  });

  it('names the checks that return false, throw or do not answer in time', async () => {
    const service = new HealthService();
    service.register({ name: 'ok', check: () => Promise.resolve(true) });
    service.register({ name: 'false', check: () => Promise.resolve(false) });
    service.register({ name: 'throws', check: () => Promise.reject(new Error('secret detail')) });
    service.register({ name: 'hangs', check: () => new Promise<void>(() => undefined) });
    const pending = service.readiness();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await pending).toEqual({ ready: false, failed: ['false', 'throws', 'hangs'] });
  });

  it('is not ready once shutdown has begun', async () => {
    const service = new HealthService();
    service.onModuleDestroy();
    expect(await service.readiness()).toEqual({ ready: false, failed: ['shutting_down'] });
  });
});
