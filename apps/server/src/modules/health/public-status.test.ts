import { describe, expect, it } from 'vitest';
import { startTestApi } from '../../../test/helpers.js';
import { ProblemException } from '../../common/errors/problem.js';
import { HealthService } from './health.service.js';
import { PublicStatusController } from './public-status.controller.js';
import { PublicStatusService } from './public-status.service.js';

/** A service whose dependency check the test settles by hand, on a clock the test moves. */
function setup() {
  const health = new HealthService();
  const settle: ((ok: boolean) => void)[] = [];
  health.register({
    name: 'database',
    check: () => new Promise<boolean>((resolve) => settle.push(resolve)),
  });
  const clock = { ms: 0 };
  const status = new PublicStatusService(health, () => clock.ms);
  /** Finishes the newest check and returns what `pending` answers. */
  const finish = async (ok: boolean, pending: Promise<boolean>) => {
    settle.at(-1)?.(ok);
    return pending;
  };
  return { health, status, clock, finish, checks: () => settle.length };
}

describe('PublicStatusService', () => {
  it('shares one running check between concurrent callers', async () => {
    const { status, finish, checks } = setup();
    const all = [status.isReady(), status.isReady(), status.isReady()];
    expect(checks()).toBe(1);
    await finish(true, all[0]!);
    expect(await Promise.all(all)).toEqual([true, true, true]);
    expect(checks()).toBe(1);
  });

  it.each([true, false])(
    'reuses the answer %s for 5 s after the check finished, not after it started',
    async (ok) => {
      const { status, clock, finish, checks } = setup();
      const first = status.isReady();
      clock.ms = 1500;
      expect(await finish(ok, first)).toBe(ok);
      clock.ms = 6499;
      expect(await status.isReady()).toBe(ok);
      expect(checks()).toBe(1);
      clock.ms = 6500;
      const second = status.isReady();
      expect(checks()).toBe(2);
      expect(await finish(!ok, second)).toBe(!ok);
    },
  );

  it('does not start a second check while one runs, however long it takes', async () => {
    const { status, clock, finish, checks } = setup();
    const first = status.isReady();
    clock.ms = 60_000;
    const second = status.isReady();
    expect(checks()).toBe(1);
    await finish(true, first);
    expect(await second).toBe(true);
  });

  it('answers not ready at once while shutting down, never a cached ok', async () => {
    const { health, status, finish, checks } = setup();
    await finish(true, status.isReady());
    health.beginDrain();
    expect(await status.isReady()).toBe(false);
    expect(checks()).toBe(1);
  });

  it('does not answer ok to a caller whose check finishes after the stop signal', async () => {
    const { health, status, finish } = setup();
    const pending = status.isReady();
    health.beginDrain();
    expect(await status.isReady()).toBe(false);
    expect(await finish(true, pending)).toBe(false);
  });
});

describe('PublicStatusController', () => {
  it('answers ok, or not_ready without detail or errors', async () => {
    const { health, status, finish } = setup();
    const controller = new PublicStatusController(status);
    const ok = controller.get();
    await finish(true, status.isReady());
    expect(await ok).toEqual({ status: 'ok' });
    health.beginDrain();
    const error: unknown = await controller.get().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProblemException);
    expect(error).toMatchObject({ code: 'not_ready', detail: undefined, errors: undefined });
    expect((error as ProblemException).getStatus()).toBe(503);
  });
});

describe('GET /api/v1/status over HTTP', () => {
  it('is served by the public listener only, without sign-in, and is never cacheable', async () => {
    const api = await startTestApi();
    try {
      const get = () => fetch(`${api.base}/api/v1/status`);
      const headers = (res: Response) => [
        res.headers.get('cache-control'),
        res.headers.get('pragma'),
      ];

      const ok = await get();
      expect([ok.status, ...headers(ok)]).toEqual([200, 'no-store', 'no-cache']);
      expect(await ok.json()).toEqual({ status: 'ok' });
      expect((await fetch(`${api.internalBase}/api/v1/status`)).status).toBe(404);

      api.app.get(HealthService).beginDrain();
      const down = await get();
      expect([down.status, ...headers(down)]).toEqual([503, 'no-store', 'no-cache']);
      expect(await down.json()).toEqual({
        title: 'Service unavailable',
        status: 503,
        code: 'not_ready',
      });
    } finally {
      await api.close();
    }
  });
});
