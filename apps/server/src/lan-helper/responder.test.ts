// With a stubbed socket: a datagram from source port 0 cannot be sent for real, and a burst cannot
// lose packets here.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { startDiscoveryResponder } from './responder.js';

const stub = vi.hoisted(() => {
  type Listener = (datagram: Buffer, sender: { address: string; port: number }) => void;
  const listeners = new Map<string, Listener>();
  return {
    listeners,
    socket: {
      on: (event: string, listener: Listener) => listeners.set(event, listener),
      once: vi.fn(),
      off: vi.fn(),
      bind: (_port: number, _host: string, bound: () => void) => bound(),
      address: () => ({ port: 47810 }),
      send: vi.fn(),
      close: vi.fn(),
    },
  };
});
vi.mock('node:dgram', () => ({ createSocket: () => stub.socket }));

const QUESTION = Buffer.from(
  JSON.stringify({ club: 'discover', v: 1, nonce: 'DDDDDDDDDDDDDDDDDDDDDD' }),
);

async function receive(): Promise<(datagram: Buffer, port: number) => void> {
  await startDiscoveryResponder({ httpsPort: 443, onError: vi.fn() });
  const listener = stub.listeners.get('message')!;
  return (datagram, port) => listener(datagram, { address: '192.0.2.7', port });
}

beforeEach(() => stub.socket.send.mockClear());

describe('startDiscoveryResponder', () => {
  it('does not answer a question from source port 0', async () => {
    const message = await receive();
    message(QUESTION, 0);
    expect(stub.socket.send).not.toHaveBeenCalled();
  });

  it('answers nothing in a burst of junk and still answers the question after it', async () => {
    const message = await receive();
    for (let i = 0; i < 10_000; i += 1) {
      message(Buffer.alloc(i % 300, i % 256), 1 + (i % 65535));
    }
    expect(stub.socket.send).not.toHaveBeenCalled();
    message(QUESTION, 50000);
    expect(stub.socket.send).toHaveBeenCalledExactlyOnceWith(
      expect.any(Buffer),
      50000,
      '192.0.2.7',
      expect.any(Function),
    );
  });
});
