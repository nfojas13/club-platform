// The wake socket as the process opens it. Discovery is on the loopback address, and no request
// here sends a packet.
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runLanHelper } from './run.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function socketPath(): string {
  if (process.platform === 'win32') return `\\\\.\\pipe\\club-test-${randomUUID()}`;
  const dir = mkdtempSync(join(tmpdir(), 'clw-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'wake.sock');
}

const check = (path: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = connect({ path });
    let received = '';
    socket.on('data', (chunk) => (received += chunk.toString()));
    socket.on('error', reject);
    socket.on('close', () => resolve(received));
    socket.write('{"v":1,"op":"check"}\n');
  });

async function start(path: string) {
  const proc = { on: vi.fn(), exit: vi.fn() };
  const helper = await runLanHelper({
    env: { LAN_HELPER_HTTPS_PORT: '443', LAN_HELPER_SOCKET: path, LOG_LEVEL: 'silent' },
    proc,
    listen: { host: '127.0.0.1', port: 0 },
    wake: { interfaces: () => ({}) },
  });
  if (helper !== undefined) cleanups.push(helper.close);
  return { helper, proc };
}

describe('runLanHelper with a wake socket', () => {
  it('answers on it, and stops answering once closed', async () => {
    const path = socketPath();
    const { helper } = await start(path);
    expect(await check(path)).toBe('{"v":1,"ok":false,"error":"no_network"}\n');
    await helper?.close();
    cleanups.pop();
    await expect(check(path)).rejects.toThrow();
  });

  it('goes on with discovery when the socket cannot be opened', async () => {
    // A folder that does not exist; on Windows a pipe name that is taken.
    let path = join(tmpdir(), `missing-${randomUUID().slice(0, 8)}`, 'wake.sock');
    if (process.platform === 'win32') {
      path = socketPath();
      await start(path);
    }
    const { helper, proc } = await start(path);
    expect(helper?.port).toBeGreaterThan(0);
    expect(proc.exit).not.toHaveBeenCalled();
  });

  it.each(['wake.sock', `/${'a'.repeat(120)}`])('refuses to start with %j', async (value) => {
    const proc = { on: vi.fn(), exit: vi.fn() };
    const stderr = vi.fn();
    const helper = await runLanHelper({
      env: { LAN_HELPER_HTTPS_PORT: '443', LAN_HELPER_SOCKET: value },
      proc,
      stderr,
      listen: { host: '127.0.0.1', port: 0 },
    });
    expect(helper).toBeUndefined();
    expect(proc.exit).toHaveBeenCalledWith(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('LAN_HELPER_SOCKET'));
  });
});
