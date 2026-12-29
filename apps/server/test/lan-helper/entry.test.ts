/** P2-37: the entry point of the LAN helper process. No port is opened. */
import { afterEach, describe, expect, it, vi } from 'vitest';

const runLanHelper = vi.hoisted(() => vi.fn());
vi.mock('../../src/lan-helper/run.js', () => ({ runLanHelper }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('main-lan-helper', () => {
  it('starts the helper with the environment of the process', async () => {
    runLanHelper.mockResolvedValueOnce(undefined);
    await import('../../src/main-lan-helper.js');
    expect(runLanHelper).toHaveBeenLastCalledWith({ env: process.env, proc: process });
  });

  it('says why it could not start and exits with 1', async () => {
    runLanHelper.mockRejectedValueOnce(new Error('Cannot listen on UDP 0.0.0.0:47810'));
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await import('../../src/main-lan-helper.js');
    expect(stderr).toHaveBeenCalledWith(
      'lan helper failed to start: Cannot listen on UDP 0.0.0.0:47810\n',
    );
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
