import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { runApi, runWorker, type RunDeps } from '../src/bootstrap/run.js';
import type { ProcessLike } from '../src/bootstrap/shutdown.js';
import { FAKE_SECRET, addressOf, freePort, validEnv } from './helpers.js';

class FakeProcess extends EventEmitter implements ProcessLike {
  readonly exits: number[] = [];
  private onExit: (() => void) | undefined;
  readonly exited = new Promise<void>((resolve) => (this.onExit = resolve));

  exit(code: number): void {
    this.exits.push(code);
    this.onExit?.();
  }
}

async function deps(overrides: Record<string, string> = {}) {
  const proc = new FakeProcess();
  const port = await freePort();
  const stderr: string[] = [];
  const value: RunDeps = {
    env: {
      ...validEnv,
      API_PORT: String(port),
      LOG_LEVEL: 'silent',
      SHUTDOWN_GRACE_MS: '0',
      ...overrides,
    },
    proc,
    withDatabase: false,
    stderr: (text) => stderr.push(text),
  };
  return { proc, port, stderr, value };
}

describe('API process', () => {
  it.each(['SIGTERM', 'SIGINT'] as const)(
    'serves requests and stops cleanly on %s',
    async (signal) => {
      const { proc, port, value } = await deps();
      const running = await runApi(value);
      expect(running?.port).toBe(port);
      const live = await fetch(`http://127.0.0.1:${port}/api/v1/health/live`);
      expect(live.status).toBe(200);

      proc.emit(signal);
      await proc.exited;

      expect(proc.exits).toEqual([0]);
      await expect(fetch(`http://127.0.0.1:${port}/api/v1/health/live`)).rejects.toThrow();
    },
  );

  it('listens on 127.0.0.1 by default, on the port of API_PORT, and reports the bound port', async () => {
    const { proc, port, value } = await deps();
    const running = await runApi(value);
    const address = addressOf(running!.app);
    expect(address).toMatchObject({ address: '127.0.0.1', port });
    expect(running!.port).toBe(address.port);
    proc.emit('SIGTERM');
    await proc.exited;
  });

  it('fails readiness at the signal, serves during the grace period, then closes', async () => {
    const { proc, port, value } = await deps({ SHUTDOWN_GRACE_MS: '400' });
    await runApi(value);
    const base = `http://127.0.0.1:${port}/api/v1/health`;
    expect((await fetch(`${base}/ready`)).status).toBe(200);

    proc.emit('SIGTERM');
    const ready = await fetch(`${base}/ready`);
    expect(ready.status).toBe(503);
    expect(await ready.json()).toMatchObject({
      code: 'not_ready',
      detail: 'Not ready: shutting_down',
    });
    expect((await fetch(`${base}/live`)).status).toBe(200);
    expect(proc.exits).toEqual([]);

    await proc.exited;
    expect(proc.exits).toEqual([0]);
    await expect(fetch(`${base}/live`)).rejects.toThrow();
  });

  it('honours an explicit HOST override', async () => {
    const { proc, value } = await deps({ HOST: '127.0.0.2' });
    const running = await runApi(value);
    const address = addressOf(running!.app);
    // 127.0.0.2 is a valid loopback address on Linux and Windows; macOS may refuse it.
    expect(address.address).toBe('127.0.0.2');
    proc.emit('SIGTERM');
    await proc.exited;
  });

  it('refuses to start on invalid configuration: message on stderr, exit 1, no secret', async () => {
    const { proc, stderr, port, value } = await deps({
      DATABASE_URL: `mysql://root:${FAKE_SECRET}@db/club`,
      API_PORT: FAKE_SECRET,
    });
    const running = await runApi(value);
    expect(running).toBeUndefined();
    expect(proc.exits).toEqual([1]);
    const text = stderr.join('');
    expect(text).toContain('Invalid configuration:');
    expect(text).toContain('DATABASE_URL: must be a postgres:// or postgresql:// URL');
    expect(text).toContain('API_PORT: must be a whole number from 1 to 65535');
    expect(text).not.toContain(FAKE_SECRET);
    await expect(fetch(`http://127.0.0.1:${port}/api/v1/health/live`)).rejects.toThrow();
  });

  it('refuses to start when the configuration is missing', async () => {
    const proc = new FakeProcess();
    const stderr: string[] = [];
    await runApi({ env: {}, proc, withDatabase: false, stderr: (t) => stderr.push(t) });
    expect(proc.exits).toEqual([1]);
    expect(stderr.join('')).toContain('DATABASE_URL: is required but not set');
  });
});

describe('worker process', () => {
  it.each(['SIGTERM', 'SIGINT'] as const)(
    'starts without HTTP and stops cleanly on %s',
    async (signal) => {
      const { proc, port, value } = await deps();
      const running = await runWorker(value);
      expect(running).toBeDefined();
      await expect(fetch(`http://127.0.0.1:${port}/api/v1/health/live`)).rejects.toThrow();

      proc.emit(signal);
      await proc.exited;
      expect(proc.exits).toEqual([0]);
    },
  );

  it('shares the configuration check with the API', async () => {
    const proc = new FakeProcess();
    const stderr: string[] = [];
    await runWorker({
      env: { REDIS_URL: validEnv.REDIS_URL },
      proc,
      withDatabase: false,
      stderr: (t) => stderr.push(t),
    });
    expect(proc.exits).toEqual([1]);
    expect(stderr.join('')).toContain('DATABASE_URL: is required but not set');
  });
});
