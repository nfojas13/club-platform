import { EventEmitter } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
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
  const internalPort = await freePort();
  const stderr: string[] = [];
  const value: RunDeps = {
    env: {
      ...validEnv,
      API_PORT: String(port),
      INTERNAL_PORT: String(internalPort),
      LOG_LEVEL: 'silent',
      SHUTDOWN_GRACE_MS: '0',
      ...overrides,
    },
    proc,
    withDatabase: false,
    stderr: (text) => stderr.push(text),
  };
  return { proc, port, internalPort, stderr, value };
}

describe('API process', () => {
  it.each(['SIGTERM', 'SIGINT'] as const)(
    'serves requests and stops cleanly on %s',
    async (signal) => {
      const { proc, port, internalPort, value } = await deps();
      const running = await runApi(value);
      expect(running?.port).toBe(port);
      expect(running?.internalPort).toBe(internalPort);
      const live = await fetch(`http://127.0.0.1:${internalPort}/api/v1/health/live`);
      expect(live.status).toBe(200);

      proc.emit(signal);
      await proc.exited;

      expect(proc.exits).toEqual([0]);
      await expect(fetch(`http://127.0.0.1:${internalPort}/api/v1/health/live`)).rejects.toThrow();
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
    const { proc, port, internalPort, value } = await deps({ SHUTDOWN_GRACE_MS: '400' });
    await runApi(value);
    const base = `http://127.0.0.1:${internalPort}/api/v1/health`;
    const publicUrl = `http://127.0.0.1:${port}/api/v1/nope`;
    expect((await fetch(`${base}/ready`)).status).toBe(200);

    proc.emit('SIGTERM');
    const ready = await fetch(`${base}/ready`);
    expect(ready.status).toBe(503);
    expect(await ready.json()).toMatchObject({
      code: 'not_ready',
      detail: 'Not ready: shutting_down',
    });
    expect((await fetch(`${base}/live`)).status).toBe(200);
    // The public listener still answers during the grace period.
    expect((await fetch(publicUrl)).status).toBe(404);
    expect(proc.exits).toEqual([]);

    await proc.exited;
    expect(proc.exits).toEqual([0]);
    await expect(fetch(`${base}/live`)).rejects.toThrow();
    await expect(fetch(publicUrl)).rejects.toThrow();
  });

  it('listens on 127.0.0.1 by default for the internal listener too', async () => {
    const { proc, internalPort, value } = await deps();
    const running = await runApi(value);
    expect(addressOf(running!.internalApp)).toMatchObject({
      address: '127.0.0.1',
      port: internalPort,
    });
    proc.emit('SIGTERM');
    await proc.exited;
  });

  it('refuses to start when INTERNAL_PORT equals API_PORT', async () => {
    const port = await freePort();
    const { proc, stderr, value } = await deps({
      API_PORT: String(port),
      INTERNAL_PORT: String(port),
    });
    expect(await runApi(value)).toBeUndefined();
    expect(proc.exits).toEqual([1]);
    expect(stderr.join('')).toContain('INTERNAL_PORT: must differ from API_PORT');
    await expect(fetch(`http://127.0.0.1:${port}/api/v1/health/live`)).rejects.toThrow();
  });

  it.each(['API_PORT', 'INTERNAL_PORT'] as const)(
    'fails to start when the port of %s is taken, and leaves the other one closed',
    async (setting) => {
      const taken = createServer();
      await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
      const busy = (taken.address() as AddressInfo).port;
      try {
        const { port, internalPort, value } = await deps({ [setting]: String(busy) });
        await expect(runApi(value)).rejects.toThrow(
          new RegExp(`Cannot listen on 127\\.0\\.0\\.1:${busy} \\(EADDRINUSE\\).*${setting}`),
        );
        const other = setting === 'API_PORT' ? internalPort : port;
        await expect(fetch(`http://127.0.0.1:${other}/api/v1/health/live`)).rejects.toThrow();
      } finally {
        await new Promise((resolve) => taken.close(resolve));
      }
    },
  );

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
    const { proc, stderr, port, internalPort, value } = await deps({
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
    await expect(fetch(`http://127.0.0.1:${internalPort}/api/v1/health/live`)).rejects.toThrow();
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
      const { proc, port, internalPort, value } = await deps();
      const running = await runWorker(value);
      expect(running).toBeDefined();
      await expect(fetch(`http://127.0.0.1:${port}/api/v1/health/live`)).rejects.toThrow();
      await expect(fetch(`http://127.0.0.1:${internalPort}/api/v1/health/live`)).rejects.toThrow();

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
