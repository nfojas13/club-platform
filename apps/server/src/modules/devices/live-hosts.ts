import { Injectable } from '@nestjs/common';

/** A socket is live only this long after its last ping answer or heartbeat. */
export const LIVE_SOCKET_MS = 30_000;

/**
 * Which PCs have a live host socket, and with which boot id (ADR 0027). The host socket is the only
 * writer. In memory: the sockets are of this process. A socket that died without closing stops
 * counting after `LIVE_SOCKET_MS` of silence, so that it does not keep its PC out. Time is the
 * process's monotonic clock: a clock step changes nothing.
 *
 * A PC's socket can be replaced before the old one closes. So each socket gives its own, unique id
 * to all three calls, and only the id of the current socket changes its entry.
 */
@Injectable()
export class LiveHosts {
  readonly #sockets = new Map<
    string,
    { bootId: string; socketId: string; setupKeyId: string; heardAt: number }
  >();

  /** An accepted socket, which counts as heard from now, with the setup key of its token. */
  connected(deviceId: string, bootId: string, socketId: string, setupKeyId = ''): void {
    this.#sockets.set(deviceId, { bootId, socketId, setupKeyId, heardAt: performance.now() });
  }

  /** A new token on the same socket, which may be of another setup key. */
  renewed(deviceId: string, socketId: string, setupKeyId: string): void {
    const socket = this.#sockets.get(deviceId);
    if (socket?.socketId === socketId) socket.setupKeyId = setupKeyId;
  }

  /** A ping answer or a heartbeat on the PC's socket. */
  heard(deviceId: string, socketId: string): void {
    const socket = this.#sockets.get(deviceId);
    if (socket?.socketId === socketId) socket.heardAt = performance.now();
  }

  disconnected(deviceId: string, socketId: string): void {
    if (this.#sockets.get(deviceId)?.socketId === socketId) this.#sockets.delete(deviceId);
  }

  /** True while the PC's socket still answers, whatever its boot id. */
  answers(deviceId: string): boolean {
    return this.#answering(deviceId) !== undefined;
  }

  /** The socket the PC is connected with now, if any. */
  current(deviceId: string): { bootId: string; socketId: string; setupKeyId: string } | undefined {
    const socket = this.#answering(deviceId);
    return (
      socket && { bootId: socket.bootId, socketId: socket.socketId, setupKeyId: socket.setupKeyId }
    );
  }

  /** True when the PC is connected now with this boot id. */
  isLive(deviceId: string, bootId: string): boolean {
    return this.#answering(deviceId)?.bootId === bootId;
  }

  /** True when the PC is connected now with another boot id than this one. */
  isAnotherBoot(deviceId: string, bootId: string): boolean {
    const socket = this.#answering(deviceId);
    return socket !== undefined && socket.bootId !== bootId;
  }

  #answering(deviceId: string) {
    const socket = this.#sockets.get(deviceId);
    return socket !== undefined && performance.now() - socket.heardAt <= LIVE_SOCKET_MS
      ? socket
      : undefined;
  }
}
