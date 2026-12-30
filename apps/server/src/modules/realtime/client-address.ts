import type { IncomingMessage } from 'node:http';
import { normalizeIp } from '../auth/index.js';

/**
 * The client address of an upgrade request. An upgrade does not pass through Express, so the
 * request is given Express's own request prototype: `ip` is then exactly HTTP's `req.ip`, with the
 * same `trust proxy` setting, and nothing here reads X-Forwarded-For.
 */
export function rawClientAddressOf(express: { readonly request: object }) {
  return (request: IncomingMessage): string | undefined => {
    const view = Object.create(express.request, {
      headers: { value: request.headers },
      socket: { value: request.socket },
    }) as { readonly ip?: string };
    return view.ip;
  };
}

/** As `rawClientAddressOf`, in the form that limits count by. */
export function clientAddressOf(express: { readonly request: object }) {
  const raw = rawClientAddressOf(express);
  return (request: IncomingMessage): string => normalizeIp(raw(request));
}
