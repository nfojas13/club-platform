import { createServer, connect as tcpConnect, type AddressInfo, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isLocalPortClash, retryLocalPortClash } from './connect.js';
import { rowsOf, Sandbox } from './sandbox.js';

/** The test harness itself: connection reuse must not carry anything from one call to the next. */
let sandbox: Sandbox;

beforeAll(async () => {
  sandbox = await Sandbox.create();
});

afterAll(async () => {
  await sandbox?.destroy();
});

const pid = (url: string) =>
  sandbox.as(url, async (c) => (await rowsOf(c, 'SELECT pg_backend_pid() AS pid'))[0]?.pid);

describe('connections of the sandbox', () => {
  it('reuses a superuser connection', async () => {
    const first = await pid(sandbox.superUrl());
    expect(await pid(sandbox.superUrl())).toBe(first);
  });

  it('opens a new connection for the application and migration roles', async () => {
    for (const url of [sandbox.appUrl(), sandbox.migratorUrl()]) {
      expect(await pid(url)).not.toBe(await pid(url));
    }
  });

  it('gives two superuser calls at the same time a connection each', async () => {
    await sandbox.as(sandbox.superUrl(), async (outer) => {
      const inner = await pid(sandbox.superUrl());
      expect((await rowsOf(outer, 'SELECT pg_backend_pid() AS pid'))[0]?.pid).not.toBe(inner);
    });
  });

  it('rolls back a transaction and resets the session that a superuser call left behind', async () => {
    const leftIn = await sandbox.as(sandbox.superUrl(), async (c) => {
      await c.query('SET session_replication_role = replica');
      await c.query('CREATE TEMP TABLE left_over (id int)');
      await c.query('SELECT pg_advisory_lock(7160002)');
      await c.query('BEGIN');
      await c.query('CREATE TABLE never_committed (id int)');
      return (await rowsOf(c, 'SELECT pg_backend_pid() AS pid'))[0]?.pid;
    });
    await sandbox.as(sandbox.superUrl(), async (c) => {
      const [state] = await rowsOf(
        c,
        `SELECT pg_backend_pid() AS pid,
                current_setting('session_replication_role') AS replication,
                to_regclass('pg_temp.left_over') AS temp,
                to_regclass('never_committed') AS uncommitted,
                (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()) AS locks`,
      );
      expect(state).toEqual({
        pid: leftIn,
        replication: 'origin',
        temp: null,
        uncommitted: null,
        locks: 0,
      });
    });
  });

  it('does not reuse the connection of a superuser call that failed', async () => {
    let failed: unknown;
    await expect(
      sandbox.as(sandbox.superUrl(), async (c) => {
        failed = (await rowsOf(c, 'SELECT pg_backend_pid() AS pid'))[0]?.pid;
        await c.query('SELECT 1 / 0');
      }),
    ).rejects.toThrow('division by zero');
    expect(await pid(sandbox.superUrl())).not.toBe(failed);
  });
});

describe('retry of a local port clash', () => {
  it('recognises the error of a connect from a port that is still in TIME_WAIT', async () => {
    const server = createServer((s) => s.on('end', () => s.end()));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const open = (localPort?: number) =>
      new Promise<Socket>((resolve, reject) => {
        const socket = tcpConnect({ host: '127.0.0.1', port, ...(localPort && { localPort }) });
        socket.once('connect', () => resolve(socket)).once('error', reject);
      });
    try {
      const first = await open();
      const used = first.localPort;
      await new Promise((resolve) => first.once('close', resolve).end());
      const again = await open(used).then(
        (socket) => socket.destroy(),
        (err: unknown) => err,
      );
      // Windows refuses it, as described; another system may allow the reuse.
      if (process.platform === 'win32') expect(isLocalPortClash(again)).toBe(true);
    } finally {
      server.close();
    }
  });

  const failure = (code: string, syscall: string) =>
    Object.assign(new Error(`${syscall} ${code}`), { code, syscall });

  it('tries again after a clash', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const open = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(failure('EADDRINUSE', 'connect'))
      .mockResolvedValue('connected');
    await expect(retryLocalPortClash(open)).resolves.toBe('connected');
    expect(open).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it.each([
    ['ECONNREFUSED', 'connect'],
    ['ECONNRESET', 'read'],
    ['EADDRINUSE', 'listen'],
    ['28P01', 'connect'],
  ])('passes on %s from %s at once', async (code, syscall) => {
    const open = vi.fn().mockRejectedValue(failure(code, syscall));
    await expect(retryLocalPortClash(open)).rejects.toThrow(`${syscall} ${code}`);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('gives up after five clashes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const open = vi.fn().mockRejectedValue(failure('EADDRINUSE', 'connect'));
    await expect(retryLocalPortClash(open)).rejects.toThrow('connect EADDRINUSE');
    expect(open).toHaveBeenCalledTimes(5);
    warn.mockRestore();
  });
});
