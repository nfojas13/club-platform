import { Injectable } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

/** `ip` is the client address as HTTP's `req.ip` would be (TRUST_PROXY). */
export type UpgradeHandler = (
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  ip: string | undefined,
) => void;

/**
 * The sockets of other modules. The API's HTTP server has one `upgrade` listener, in
 * `RealtimeModule`, which picks the handler by path; a path with no handler of its own goes to the
 * manager socket, which answers 404 to every path but its own.
 */
@Injectable()
export class UpgradeRoutes {
  readonly #handlers = new Map<string, UpgradeHandler>();

  add(path: string, handler: UpgradeHandler): void {
    if (this.#handlers.has(path)) throw new Error(`Two sockets for ${path}`);
    this.#handlers.set(path, handler);
  }

  /** By the path alone: the handler decides about a query string. */
  find(url: string | undefined): UpgradeHandler | undefined {
    return this.#handlers.get(url?.split('?')[0] ?? '');
  }
}
