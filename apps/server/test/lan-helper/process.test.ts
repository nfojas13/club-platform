/**
 * P2-37: how the LAN helper behaves as a process. The socket and the logger are stubbed, so no
 * port is opened; the real datagrams are covered in src/lan-helper/run.test.ts.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLanHelper } from '../../src/lan-helper/run.js';

const stub = vi.hoisted(
  (): { socket?: unknown; logger: Record<string, ReturnType<typeof vi.fn>> } => ({
    logger: {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
    },
  }),
);
vi.mock('node:dgram', () => ({ createSocket: () => stub.socket }));
vi.mock('../../src/common/logging/logger.js', () => ({ createLogger: () => stub.logger }));

class FakeSocket extends EventEmitter {
  bind = vi.fn((_port: number, _host: string, bound: () => void) => bound());
  address = () => ({ port: 47810 });
  send = vi.fn(
    (_data: Buffer, _port: number, _address: string, done: (err: Error | null) => void) =>
      done(null),
  );
  close = vi.fn((done?: () => void) => done?.());
  setBroadcast = vi.fn();
}

let socket: FakeSocket;
beforeEach(() => {
  socket = new FakeSocket();
  stub.socket = socket;
});
afterEach(() => vi.clearAllMocks());

const logCalls = (): number =>
  Object.values(stub.logger).reduce((sum, method) => sum + method.mock.calls.length, 0);

async function start() {
  const proc = { on: vi.fn(), exit: vi.fn() };
  await runLanHelper({ env: { LAN_HELPER_HTTPS_PORT: '443' }, proc });
  return proc;
}

const question = (nonce: string): Buffer =>
  Buffer.from(JSON.stringify({ club: 'discover', v: 1, nonce }));

describe('LAN helper process', () => {
  it('listens on UDP 47810 of every address and cannot send to a broadcast address', async () => {
    await start();
    expect(socket.bind).toHaveBeenCalledExactlyOnceWith(47810, '0.0.0.0', expect.any(Function));
    expect(socket.setBroadcast).not.toHaveBeenCalled();
  });

  it('answers each of several senders at its own address and port only', async () => {
    await start();
    const senders = [
      { address: '192.168.1.10', port: 50001, nonce: 'a'.repeat(22) },
      { address: '192.168.1.11', port: 50002, nonce: 'b'.repeat(22) },
      { address: '192.168.1.11', port: 50003, nonce: 'c'.repeat(43) },
    ];
    for (const { address, port, nonce } of senders) {
      socket.emit('message', question(nonce), { address, port });
    }
    expect(
      socket.send.mock.calls.map(([data, port, address]) => ({
        address,
        port,
        nonce: (JSON.parse(data.toString()) as { nonce: string }).nonce,
      })),
    ).toEqual(senders);
  });

  it('writes no log line for a question, for junk or for an answer that cannot be sent', async () => {
    const proc = await start();
    const before = logCalls();
    socket.send.mockImplementation((_data, _port, _address, done) => done(new Error('EACCES')));
    const sender = { address: '255.255.255.255', port: 50000 };
    for (let i = 0; i < 100; i += 1) {
      socket.emit('message', question('d'.repeat(22)), sender);
      socket.emit('message', Buffer.from('junk'), sender);
    }
    expect(logCalls()).toBe(before);
    expect(proc.exit).not.toHaveBeenCalled();
  });

  it('logs a failed socket and exits with 1, so that the restart policy opens a new one', async () => {
    const proc = await start();
    const err = new Error('socket gone');
    socket.emit('error', err);
    expect(stub.logger.error).toHaveBeenCalledExactlyOnceWith({ err }, expect.any(String));
    expect(proc.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('closes the socket and exits with 0 on SIGINT', async () => {
    const proc = await start();
    const listener = proc.on.mock.calls.find(([signal]) => signal === 'SIGINT')?.[1] as () => void;
    listener();
    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledWith(0));
    expect(socket.close).toHaveBeenCalledOnce();
  });
});
