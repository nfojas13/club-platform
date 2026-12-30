import { Injectable } from '@nestjs/common';

/** A socket is live only this long after its last ping answer or heartbeat. */
export const LIVE_SOCKET_MS = 30_000;

/**
 * Which PCs have a live host socket, and with which boot id (ADR 0027). The host socket is the only
 * writer; until it writes here (P2-38) no PC is live. In memory: the sockets are of this process. A
 * socket that died without closing stops counting after `LIVE_SOCKET_MS` of silence, so that it
 * does not keep its PC out. Time is the process's monotonic clock: a clock step changes nothing.
 *
 * A PC's socket can be replaced before the old one closes. So each socket gives its own id to all
 * three calls, and only the id of the current socket changes its entry. Without an id a call means
 * the socket that was connected without one.
 */
@Injectable()
export class LiveHosts {
  readonly #sockets = new Map<string, { bootId: string; socketId: string; heardAt: number }>();

  /** An accepted socket, which counts as heard from now. */
  connected(deviceId: string, bootId: string, socketId = ''): void {
    this.#sockets.set(deviceId, { bootId, socketId, heardAt: performance.now() });
  }

  /** A ping answer or a heartbeat on the PC's socket. */
  heard(deviceId: string, socketId = ''): void {
    const socket = this.#sockets.get(deviceId);
    if (socket?.socketId === socketId) socket.heardAt = performance.now();
  }

  disconnected(deviceId: string, socketId = ''): void {
    if (this.#sockets.get(deviceId)?.socketId === socketId) this.#sockets.delete(deviceId);
  }

  /** True when the PC is connected now with this boot id. */
  isLive(deviceId: string, bootId: string): boolean {
    const socket = this.#sockets.get(deviceId);
    return socket?.bootId === bootId && performance.now() - socket.heardAt <= LIVE_SOCKET_MS;
  }

  /** True when the PC is connected now with another boot id than this one. */
  isAnotherBoot(deviceId: string, bootId: string): boolean {
    const socket = this.#sockets.get(deviceId);
    return (
      socket !== undefined &&
      socket.bootId !== bootId &&
      performance.now() - socket.heardAt <= LIVE_SOCKET_MS
    );
  }
}
