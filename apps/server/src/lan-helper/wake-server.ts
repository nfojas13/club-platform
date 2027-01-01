/**
 * The local socket on which the server asks for a wake (ADR 0025). Nothing from the network
 * reaches it: packets are sent only for a request that arrives here.
 */
import { createSocket } from 'node:dgram';
import { lstatSync, unlinkSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { broadcastTargets, magicPacket, WAKE_UDP_PORT } from './magic-packet.js';
import {
  encodeLine,
  isPipeName,
  lineReader,
  parseRequest,
  type HelperError,
  type HelperReply,
} from './protocol.js';

/** How long a connection may take in all, and how many are held at once. */
export const CONNECTION_TIMEOUT_MS = 2000;
const MAX_CONNECTIONS = 256;

/** One UDP socket for one request. */
export interface PacketSender {
  /** Resolves to false when the packet could not be sent. Never rejects. */
  readonly send: (packet: Buffer, port: number, address: string) => Promise<boolean>;
  readonly close: () => void;
}

/** A new socket that may broadcast. It is never read. */
export function openBroadcastSender(): Promise<PacketSender> {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4');
    let open = true;
    const close = (): void => {
      if (!open) return;
      open = false;
      socket.close();
    };
    // Stays for the life of the socket: an error event without a listener ends the process.
    socket.on('error', (err) => {
      close();
      reject(err);
    });
    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
      } catch (err) {
        close();
        reject(err instanceof Error ? err : new Error('Cannot broadcast'));
        return;
      }
      resolve({
        send: (packet, port, address) =>
          new Promise<boolean>((done) => {
            try {
              socket.send(packet, port, address, (err) => done(!err));
            } catch {
              done(false);
            }
          }),
        close,
      });
    });
  });
}

export interface WakeServerOptions {
  /** A unix socket path, on Windows a pipe name. */
  readonly path: string;
  /** A failure of the server after it started listening. */
  readonly onError: (err: Error) => void;
  /** Tests only: the networks of the machine, asked for every request. */
  readonly interfaces?: typeof networkInterfaces;
  /** Tests only: so that no test sends a real broadcast. */
  readonly openSender?: () => Promise<PacketSender>;
}

export interface WakeServer {
  /** Stops listening and drops the connections. */
  readonly close: () => Promise<void>;
}

/** Deletes a socket file that an earlier run left behind. Anything else there is an error. */
function removeLeftover(path: string): void {
  if (isPipeName(path)) return;
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found === undefined) return;
  if (!found.isSocket()) throw new Error('The socket path holds something that is not a socket');
  unlinkSync(path);
}

const refusal = (error: HelperError): HelperReply => ({ v: 1, ok: false, error });

export async function startWakeServer(options: WakeServerOptions): Promise<WakeServer> {
  const { path, onError } = options;
  const interfaces = options.interfaces ?? networkInterfaces;
  const openSender = options.openSender ?? openBroadcastSender;

  const answer = async (line: string): Promise<HelperReply> => {
    const request = parseRequest(line);
    if (request === undefined) return refusal('bad_request');
    try {
      const targets = broadcastTargets(interfaces());
      if (targets.length === 0) return refusal('no_network');
      if (request.op === 'check') return { v: 1, ok: true };
      const packet = magicPacket(request.mac);
      const sender = await openSender();
      try {
        const sent = await Promise.all(
          targets.map((address) => sender.send(packet, WAKE_UDP_PORT, address)),
        );
        return sent.includes(true) ? { v: 1, ok: true } : refusal('send_failed');
      } finally {
        sender.close();
      }
    } catch {
      return refusal('send_failed');
    }
  };

  const connections = new Set<Socket>();
  const server = createServer((socket) => {
    connections.add(socket);
    const timer = setTimeout(() => socket.destroy(), CONNECTION_TIMEOUT_MS);
    // A client that goes away is its own business.
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(timer);
      connections.delete(socket);
    });
    const read = lineReader();
    let done = false;
    socket.on('data', (chunk) => {
      if (done) return;
      const line = read(chunk);
      if (line === null) return;
      done = true;
      if (line === undefined) {
        socket.destroy();
        return;
      }
      void answer(line).then((reply) => {
        if (!socket.destroyed) socket.end(encodeLine(reply));
      });
    });
  });
  server.maxConnections = MAX_CONNECTIONS;

  removeLeftover(path);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path }, () => {
      server.off('error', reject);
      server.on('error', onError);
      resolve();
    });
  });

  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        for (const socket of connections) socket.destroy();
      }),
  };
}
