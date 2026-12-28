import { createSocket } from 'node:dgram';
import { DEVICE_PROTOCOL } from '@club/contracts';
import { discoveryAnswer, readDiscoveryQuestion } from './discovery.js';

export interface ResponderOptions {
  /** The HTTPS port of the server, which the answer names. */
  readonly httpsPort: number;
  /** A failure of the socket after it was bound. */
  readonly onError: (err: Error) => void;
  /** Tests only; clients always ask DEVICE_PROTOCOL.discoveryPort. */
  readonly port?: number;
  /** Tests only. A socket bound to one unicast address receives no broadcasts on Linux. */
  readonly host?: string;
}

export interface Responder {
  /** The UDP port the socket is bound to. */
  readonly port: number;
  readonly close: () => Promise<void>;
}

/**
 * Answers discovery questions, each to the address and port it came from. It keeps nothing and
 * writes no log line per datagram, so that traffic from the network cannot fill the log.
 */
export async function startDiscoveryResponder(options: ResponderOptions): Promise<Responder> {
  const { httpsPort, onError } = options;
  const host = options.host ?? '0.0.0.0';
  const port = options.port ?? DEVICE_PROTOCOL.discoveryPort;
  // Broadcast is never switched on, so an answer cannot be sent to a broadcast address.
  const socket = createSocket('udp4');

  socket.on('message', (datagram, sender) => {
    // send() throws for port 0, which a forged datagram can carry.
    if (sender.port === 0) return;
    const nonce = readDiscoveryQuestion(datagram);
    if (nonce === undefined) return;
    // An answer that cannot be sent is dropped: the client asks again.
    socket.send(discoveryAnswer(nonce, httpsPort), sender.port, sender.address, () => {});
  });

  await new Promise<void>((resolve, reject) => {
    const failed = (err: NodeJS.ErrnoException): void => {
      socket.close();
      reject(
        new Error(`Cannot listen on UDP ${host}:${port} (${err.code ?? 'unknown error'})`, {
          cause: err,
        }),
      );
    };
    socket.once('error', failed);
    socket.bind(port, host, () => {
      socket.off('error', failed);
      socket.on('error', onError);
      resolve();
    });
  });

  return {
    port: socket.address().port,
    close: () =>
      new Promise<void>((resolve) => {
        socket.close(() => {
          resolve();
        });
      }),
  };
}
