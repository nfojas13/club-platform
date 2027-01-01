// Real local sockets with a stand-in for the helper.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDevicesConfig } from './devices.config.js';
import { LanHelperClient } from './lan-helper.client.js';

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

const clientOf = (path: string | undefined) =>
  new LanHelperClient({ ...loadDevicesConfig({}), lanHelperSocket: path });

async function helper(respond: (socket: Socket, request: string) => void) {
  const path = socketPath();
  const requests: string[] = [];
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.on('error', () => {});
    socket.once('data', (data) => {
      requests.push(data.toString());
      respond(socket, data.toString());
    });
  });
  await new Promise<void>((resolve) => server.listen({ path }, () => resolve()));
  cleanups.push(() => {
    for (const socket of open) socket.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  return { client: clientOf(path), requests };
}

describe('LanHelperClient', () => {
  it('sends one line on a connection of its own and reads the answer', async () => {
    const { client, requests } = await helper((socket) => socket.end('{"v":1,"ok":true}\n'));
    expect(await client.check()).toEqual({ ok: true });
    expect(await client.wake('00:11:22:aa:bb:cc')).toEqual({ ok: true });
    expect(requests).toEqual([
      '{"v":1,"op":"check"}\n',
      '{"v":1,"op":"wake","mac":"00:11:22:aa:bb:cc"}\n',
    ]);
  });

  it('does not end its side before the reply', async () => {
    let ended = false;
    const { client } = await helper((socket) => {
      socket.on('end', () => (ended = true));
      setTimeout(() => socket.write(ended ? 'ended\n' : '{"v":1,"ok":true}\n'), 100);
    });
    expect(await client.check()).toEqual({ ok: true });
  });

  it.each([
    ['a refusal', '{"v":1,"ok":false,"error":"no_network"}\n', 'no_network'],
    ['nonsense', 'hello\n', 'unreadable'],
    ['an unknown field', '{"v":1,"ok":true,"x":1}\n', 'unreadable'],
    ['a line without an end', 'x'.repeat(300), 'unreadable'],
    ['half a line and a close', '{"v":1', 'unreadable'],
    ['nothing', '', 'unreadable'],
  ])('is not ok after %s', async (_name, reply, reason) => {
    const { client } = await helper((socket) => socket.end(reply));
    expect(await client.check()).toEqual({ ok: false, reason });
  });

  it('gives up after 1 s on a helper that hangs', async () => {
    const { client } = await helper(() => {});
    const began = performance.now();
    expect(await client.check()).toEqual({ ok: false, reason: 'timeout' });
    expect(performance.now() - began).toBeGreaterThan(900);
    expect(performance.now() - began).toBeLessThan(2000);
  });

  it('is not ok without a setting or without a helper, and never throws', async () => {
    expect(await clientOf(undefined).check()).toEqual({ ok: false, reason: 'not_configured' });
    expect(await clientOf(socketPath()).wake('00:11:22:aa:bb:cc')).toMatchObject({
      ok: false,
      reason: 'unreachable',
      code: 'ENOENT',
    });
  });

  it('reads the setting, which is optional and checked', () => {
    const path = process.platform === 'win32' ? '\\\\.\\pipe\\club' : '/run/club/wake.sock';
    expect(loadDevicesConfig({ LAN_HELPER_SOCKET: path }).lanHelperSocket).toBe(path);
    expect(loadDevicesConfig({ LAN_HELPER_SOCKET: '' }).lanHelperSocket).toBeUndefined();
    expect(() => loadDevicesConfig({ LAN_HELPER_SOCKET: 'wake.sock' })).toThrow(
      /LAN_HELPER_SOCKET/,
    );
  });
});
