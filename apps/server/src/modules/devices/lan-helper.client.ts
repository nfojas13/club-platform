import { connect, type Socket } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import {
  encodeLine,
  lineReader,
  parseReply,
  type HelperError,
  type HelperRequest,
} from '../../lan-helper/protocol.js';
import type { DevicesConfig } from './devices.config.js';
import { DEVICES_CONFIG } from './devices.tokens.js';

/** All one call may take, connecting included (ADR 0025). */
export const HELPER_TIMEOUT_MS = 1000;

export type HelperFailure =
  HelperError | 'not_configured' | 'unreachable' | 'timeout' | 'unreadable';

export type HelperResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: HelperFailure; readonly code?: string | undefined };

const failed = (reason: HelperFailure, code?: string): HelperResult => ({
  ok: false,
  reason,
  ...(code === undefined ? {} : { code }),
});

/**
 * Asks the LAN helper over its local socket, with a new connection for every call, so that
 * neither side has to be started first. No call ever throws.
 */
@Injectable()
export class LanHelperClient {
  constructor(@Inject(DEVICES_CONFIG) private readonly config: DevicesConfig) {}

  /** Could a packet be sent now? Sends nothing. */
  check(): Promise<HelperResult> {
    return this.ask({ v: 1, op: 'check' });
  }

  wake(mac: string): Promise<HelperResult> {
    return this.ask({ v: 1, op: 'wake', mac });
  }

  private ask(request: HelperRequest): Promise<HelperResult> {
    const path = this.config.lanHelperSocket;
    if (path === undefined) return Promise.resolve(failed('not_configured'));
    return new Promise((resolve) => {
      let socket: Socket | undefined;
      // The first call decides; what a destroyed socket still reports is dropped.
      const settle = (result: HelperResult): void => {
        clearTimeout(timer);
        socket?.destroy();
        resolve(result);
      };
      const timer = setTimeout(() => settle(failed('timeout')), HELPER_TIMEOUT_MS);
      try {
        const read = lineReader();
        socket = connect({ path });
        socket.on('error', (err: NodeJS.ErrnoException) => settle(failed('unreachable', err.code)));
        socket.on('close', () => settle(failed('unreadable')));
        socket.on('data', (chunk) => {
          const line = read(chunk);
          if (line === null) return;
          const reply = line === undefined ? undefined : parseReply(line);
          if (reply === undefined) settle(failed('unreadable'));
          else settle(reply.ok ? { ok: true } : failed(reply.error));
        });
        // `write`, not `end`: the helper closes after its reply.
        socket.write(encodeLine(request));
      } catch {
        settle(failed('unreachable'));
      }
    });
  }
}
