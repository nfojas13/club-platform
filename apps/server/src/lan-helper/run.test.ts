// Real UDP sockets, on the loopback address only. Broadcast delivery needs a Linux host network.
import { createSocket, type Socket } from 'node:dgram';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runLanHelper } from './run.js';

const NONCE = 'BBBBBBBBBBBBBBBBBBBBBB';
const QUESTION = JSON.stringify({ club: 'discover', v: 1, nonce: NONCE });
const LOOPBACK = { host: '127.0.0.1', port: 0 };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const fakeProc = () => ({ on: vi.fn(), exit: vi.fn() });

async function client(): Promise<{ socket: Socket; received: string[] }> {
  const socket = createSocket('udp4');
  const received: string[] = [];
  socket.on('message', (message) => received.push(message.toString()));
  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  cleanups.push(() => socket.close());
  return { socket, received };
}

async function start(env: Record<string, string> = { LAN_HELPER_HTTPS_PORT: '8443' }) {
  const proc = fakeProc();
  const helper = await runLanHelper({
    env: { LOG_LEVEL: 'silent', ...env },
    proc,
    listen: LOOPBACK,
  });
  if (helper === undefined) throw new Error('did not start');
  return { helper, proc };
}

describe('runLanHelper', () => {
  it('answers the sender only, and stays silent for anything else', async () => {
    const { helper } = await start();
    cleanups.push(helper.close);
    const asking = await client();
    const other = await client();

    for (const junk of ['', 'junk', '{}', 'x'.repeat(5000)]) {
      asking.socket.send(junk, helper.port, '127.0.0.1');
    }
    asking.socket.send(QUESTION, helper.port, '127.0.0.1');
    await vi.waitFor(() => expect(asking.received).not.toHaveLength(0));
    // Loopback keeps the order: an answer to the junk would have arrived before this one.
    expect(asking.received.map((text) => JSON.parse(text) as unknown)).toEqual([
      { club: 'server', v: 1, nonce: NONCE, port: 8443 },
    ]);
    expect(other.received).toEqual([]);
  });

  it('closes the socket and exits with 0 on SIGTERM', async () => {
    const { proc } = await start();
    const listener = proc.on.mock.calls.find(([signal]) => signal === 'SIGTERM')?.[1] as () => void;
    listener();
    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledWith(0));
  });

  it.each([undefined, '', '0', '65536', 'https'])(
    'refuses to start with the HTTPS port %j',
    async (value) => {
      const proc = fakeProc();
      const stderr = vi.fn();
      const helper = await runLanHelper({
        env: { LAN_HELPER_HTTPS_PORT: value },
        proc,
        stderr,
        listen: LOOPBACK,
      });
      expect(helper).toBeUndefined();
      expect(proc.exit).toHaveBeenCalledWith(1);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('LAN_HELPER_HTTPS_PORT'));
    },
  );

  it('fails clearly when the port is taken', async () => {
    const taken = await client();
    const { port } = taken.socket.address();
    await expect(
      runLanHelper({
        env: { LAN_HELPER_HTTPS_PORT: '443', LOG_LEVEL: 'silent' },
        proc: fakeProc(),
        listen: { host: '127.0.0.1', port },
      }),
    ).rejects.toThrow(`Cannot listen on UDP 127.0.0.1:${port} (EADDRINUSE)`);
  });
});
