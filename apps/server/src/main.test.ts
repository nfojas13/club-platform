import { beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => ({
  runApi: vi.fn(() => Promise.resolve(undefined)),
  runWorker: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock('./bootstrap/run.js', () => run);

beforeEach(() => {
  vi.resetModules();
  run.runApi.mockClear();
  run.runWorker.mockClear();
});

describe('production entry points', () => {
  // Without the check, a process would serve on a database that is not migrated.
  it('main-api starts with the database check on', async () => {
    await import('./main-api.js');
    expect(run.runApi).toHaveBeenCalledWith(expect.objectContaining({ withDatabase: true }));
  });

  it('main-worker starts with the database check on', async () => {
    await import('./main-worker.js');
    expect(run.runWorker).toHaveBeenCalledWith(expect.objectContaining({ withDatabase: true }));
  });
});
