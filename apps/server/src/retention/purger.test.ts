import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureLogger } from '../../test/helpers.js';
import { RetentionPurger, type PurgeAlert, type PurgeJob } from './purger.js';

const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

interface Fake extends PurgeJob {
  runs: number;
  fail: boolean;
  overdue: boolean;
}

function fake(name: string): Fake {
  const job: Fake = {
    name,
    runs: 0,
    fail: false,
    overdue: false,
    purge: () => {
      job.runs += 1;
      return job.fail
        ? Promise.reject(new Error('password=hunter2 SELECT 1'))
        : Promise.resolve({ removed: 1, complete: true });
    },
    hasOverdueRows: () => Promise.resolve(job.overdue),
  };
  return job;
}

function setUp(jobs: PurgeJob[]) {
  const { logger, capture } = captureLogger();
  const alerts: PurgeAlert[] = [];
  const purger = new RetentionPurger(jobs, logger, {
    onAlert: (alert) => alerts.push(alert),
    now: () => Date.now(),
  });
  return { purger, alerts, capture };
}

describe('RetentionPurger', () => {
  it('purges when it starts and every hour, and leaves no timer after it stops', async () => {
    const job = fake('a');
    const { purger, alerts } = setUp([job]);
    purger.start();
    purger.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(job.runs).toBe(1);
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(job.runs).toBe(4);
    await purger.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(job.runs).toBe(4);
    expect(alerts).toEqual([]);
  });

  it('alerts on a failure, runs the other purges and tries again, without logging the message', async () => {
    const bad = fake('bad');
    bad.fail = true;
    const good = fake('good');
    const { purger, alerts, capture } = setUp([bad, good]);
    purger.start();
    await vi.advanceTimersByTimeAsync(HOUR);
    await purger.stop();
    expect(good.runs).toBe(2);
    expect(bad.runs).toBe(2);
    expect(alerts).toEqual([
      { event: 'purge_failed', job: 'bad', error: 'Error' },
      { event: 'purge_failed', job: 'bad', error: 'Error' },
    ]);
    expect(capture.text).toContain('purge_failed');
    expect(capture.text).not.toContain('hunter2');
  });

  it('alerts when a purge has not succeeded for 25 hours, and stops after a success', async () => {
    const job = fake('a');
    const { purger, alerts } = setUp([job]);
    purger.start();
    await vi.advanceTimersByTimeAsync(0);
    job.fail = true;
    const stale = () => alerts.filter((a) => a.event === 'purge_stale');
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(stale()).toEqual([]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(stale()).toEqual([{ event: 'purge_stale', job: 'a', hours: 25 }]);
    job.fail = false;
    alerts.length = 0;
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    await purger.stop();
    expect(alerts).toEqual([]);
  });

  it('reports a run that hangs as stale and never starts a second one beside it', async () => {
    let runs = 0;
    const hung: PurgeJob = {
      name: 'hung',
      purge: () => {
        runs += 1;
        return new Promise(() => undefined);
      },
      hasOverdueRows: () => Promise.resolve(false),
    };
    const waiting = fake('waiting');
    const { purger, alerts } = setUp([hung, waiting]);
    purger.start();
    await vi.advanceTimersByTimeAsync(25 * HOUR);
    expect(runs).toBe(1);
    expect(waiting.runs).toBe(0);
    expect(alerts.map((a) => `${a.event}:${a.job}`)).toEqual([
      'purge_stale:hung',
      'purge_stale:waiting',
    ]);
  });

  it('alerts on overdue rows although the purge reports success, also on the first run', async () => {
    const job = fake('a');
    job.overdue = true;
    const { purger, alerts } = setUp([job]);
    await purger.runOnce();
    expect(alerts).toEqual([{ event: 'purge_overdue', job: 'a' }]);
  });

  it('alerts when the overdue check fails and survives a throwing alert hook', async () => {
    const job = fake('a');
    job.hasOverdueRows = () => Promise.reject(new Error('secret value'));
    const second = fake('b');
    const { logger, capture } = captureLogger();
    const purger = new RetentionPurger([job, second], logger, {
      onAlert: () => {
        throw new Error('hook broke');
      },
    });
    await expect(purger.runOnce()).resolves.toBeUndefined();
    expect(second.runs).toBe(1);
    expect(capture.text).toContain('purge_check_failed');
    expect(capture.text).toContain('purge_alert_hook_failed');
    expect(capture.text).not.toContain('secret value');
  });

  it('handles an alert hook that returns a rejected promise', async () => {
    const job = fake('a');
    job.overdue = true;
    const { logger, capture } = captureLogger();
    const purger = new RetentionPurger([job], logger, {
      // eslint-disable-next-line @typescript-eslint/no-misused-promises -- the case under test
      onAlert: () => Promise.reject(new Error('secret value')),
    });
    await purger.runOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(capture.text).toContain('purge_alert_hook_failed');
    expect(capture.text).not.toContain('secret value');
  });

  it('stop waits for the running purge, and no further purge or check starts', async () => {
    let release = (): void => undefined;
    let checked = false;
    const slow: PurgeJob = {
      name: 'slow',
      purge: () =>
        new Promise((resolve) => {
          release = () => {
            resolve({ removed: 0, complete: false });
          };
        }),
      hasOverdueRows: () => {
        checked = true;
        return Promise.resolve(false);
      },
    };
    const next = fake('next');
    const { purger, alerts } = setUp([slow, next]);
    purger.start();
    let stopped = false;
    const stopping = purger.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(next.runs).toBe(0);
    expect(checked).toBe(false);
    expect(alerts).toEqual([]);
  });
});
