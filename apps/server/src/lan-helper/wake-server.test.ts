// Real local sockets, and UDP on the loopback address only. The networks and the UDP sender are
// injected: no test here sends a broadcast.
import { spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir, type networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { magicPacket } from './magic-packet.js';
import { openBroadcastSender, startWakeServer, type WakeServerOptions } from './wake-server.js';

const WINDOWS = process.platform === 'win32';
const MAC = '00:11:22:aa:bb:cc';
const CHECK = '{"v":1,"op":"check"}\n';
const WAKE = `{"v":1,"op":"wake","mac":"${MAC}"}\n`;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function socketPath(): string {
  if (WINDOWS) return `\\\\.\\pipe\\club-test-${randomUUID()}`;
  const dir = mkdtempSync(join(tmpdir(), 'clw-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'wake.sock');
}

const networks = (addresses: readonly string[]) => () =>
  ({
    eth0: addresses.map((address) => ({
      family: 'IPv4' as const,
      address,
      netmask: '255.255.255.0',
      internal: false,
      mac: '00:00:00:00:00:00',
      cidr: null,
    })),
  }) as ReturnType<typeof networkInterfaces>;

function fakeSender(result: (address: string) => boolean = () => true) {
  const sent: [string, number, string][] = [];
  const close = vi.fn();
  const openSender = vi.fn(() =>
    Promise.resolve({
      send: (packet: Buffer, port: number, address: string) => {
        sent.push([packet.toString('hex'), port, address]);
        return Promise.resolve(result(address));
      },
      close,
    }),
  );
  return { sent, close, openSender };
}

async function start(options: Partial<WakeServerOptions> = {}) {
  const path = options.path ?? socketPath();
  const server = await startWakeServer({
    interfaces: networks(['192.168.1.10', '10.0.0.10']),
    openSender: fakeSender().openSender,
    onError: () => {},
    ...options,
    path,
  });
  cleanups.push(server.close);
  return { server, path };
}

/** Writes and reads until the helper closes. */
function ask(path: string, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ path });
    let received = '';
    socket.on('data', (chunk) => (received += chunk.toString()));
    socket.on('error', (err: NodeJS.ErrnoException) =>
      // A dropped connection may be seen as a reset; a refused one is a failure of the test.
      err.code === 'ECONNRESET' || err.code === 'EPIPE' ? resolve(received) : reject(err),
    );
    socket.on('close', () => resolve(received));
    socket.write(text);
  });
}

describe('startWakeServer', () => {
  it('answers a check without sending anything', async () => {
    const sender = fakeSender();
    const { path } = await start({ openSender: sender.openSender });
    expect(await ask(path, CHECK)).toBe('{"v":1,"ok":true}\n');
    expect(sender.openSender).not.toHaveBeenCalled();
  });

  it('sends the packet once per network to port 9, from a socket of its own each time', async () => {
    const sender = fakeSender();
    const { path } = await start({ openSender: sender.openSender });
    expect(await ask(path, WAKE)).toBe('{"v":1,"ok":true}\n');
    expect(await ask(path, WAKE)).toBe('{"v":1,"ok":true}\n');
    const packet = magicPacket(MAC).toString('hex');
    const perWake = [
      [packet, 9, '192.168.1.255'],
      [packet, 9, '10.0.0.255'],
    ];
    expect(sender.sent).toEqual([...perWake, ...perWake]);
    expect(sender.openSender).toHaveBeenCalledTimes(2);
    expect(sender.close).toHaveBeenCalledTimes(2);
  });

  it('reads the networks anew for every request', async () => {
    let addresses: string[] = [];
    const { path } = await start({ interfaces: () => networks(addresses)() });
    expect(await ask(path, CHECK)).toContain('no_network');
    expect(await ask(path, WAKE)).toContain('no_network');
    addresses = ['192.168.1.10'];
    expect(await ask(path, CHECK)).toBe('{"v":1,"ok":true}\n');
  });

  it('is ok when one send of several succeeds, send_failed when none does', async () => {
    const some = fakeSender((address) => address === '10.0.0.255');
    const a = await start({ openSender: some.openSender });
    expect(await ask(a.path, WAKE)).toBe('{"v":1,"ok":true}\n');
    const none = await start({ openSender: fakeSender(() => false).openSender });
    expect(await ask(none.path, WAKE)).toContain('send_failed');
    const broken = await start({ openSender: () => Promise.reject(new Error('no socket')) });
    expect(await ask(broken.path, WAKE)).toContain('send_failed');
  });

  it('answers bad_request to another line and drops a line of 200 bytes', async () => {
    const sender = fakeSender();
    const { path } = await start({ openSender: sender.openSender });
    expect(await ask(path, '{"v":1,"op":"stop"}\n')).toBe(
      '{"v":1,"ok":false,"error":"bad_request"}\n',
    );
    expect(await ask(path, 'x'.repeat(200))).toBe('');
    expect(sender.sent).toEqual([]);
  });

  it('answers one request per connection', async () => {
    const sender = fakeSender();
    const { path } = await start({ openSender: sender.openSender });
    expect(await ask(path, WAKE + WAKE)).toBe('{"v":1,"ok":true}\n');
    expect(sender.sent).toHaveLength(2);
  });

  it('drops a connection that sends no line within 2 s', async () => {
    const { path } = await start();
    const began = performance.now();
    expect(await ask(path, '{"v":1')).toBe('');
    expect(performance.now() - began).toBeGreaterThan(1500);
    expect(performance.now() - began).toBeLessThan(4000);
  });

  it('drops the open connections when it closes', async () => {
    const { server, path } = await start();
    const socket = connect({ path });
    socket.on('error', () => {});
    await once(socket, 'connect');
    const closed = once(socket, 'close');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await server.close();
    await closed;
  });

  it.runIf(WINDOWS)('fails when the socket is taken on Windows', async () => {
    const { path } = await start();
    await expect(startWakeServer({ path, onError: () => {} })).rejects.toThrow('EADDRINUSE');
  });

  it.skipIf(WINDOWS)('replaces the socket a killed helper left behind', async () => {
    const path = socketPath();
    // Closing a server deletes its file, so a process that listens is killed instead.
    const script =
      'require("node:net").createServer().listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"))';
    spawnSync(process.execPath, ['-e', script, path], { stdio: 'ignore' });
    expect(existsSync(path)).toBe(true);
    await start({ path });
    expect(await ask(path, CHECK)).toBe('{"v":1,"ok":true}\n');
  });

  it.skipIf(WINDOWS)('deletes nothing that is not a socket', async () => {
    const path = socketPath();
    writeFileSync(path, 'keep');
    await expect(startWakeServer({ path, onError: () => {} })).rejects.toThrow('not a socket');
    expect(existsSync(path)).toBe(true);
  });
});

describe('openBroadcastSender', () => {
  it('sends a datagram and can be closed twice', async () => {
    const receiver = createSocket('udp4');
    receiver.bind(0, '127.0.0.1');
    await once(receiver, 'listening');
    cleanups.push(() => receiver.close());
    const received = once(receiver, 'message') as Promise<[Buffer]>;
    const sender = await openBroadcastSender();
    // A unicast address: nothing leaves this machine.
    expect(await sender.send(magicPacket(MAC), receiver.address().port, '127.0.0.1')).toBe(true);
    expect((await received)[0]).toEqual(magicPacket(MAC));
    expect(await sender.send(magicPacket(MAC), 0, '127.0.0.1')).toBe(false);
    sender.close();
    sender.close();
  });
});
