import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ExpressAdapter } from '@nestjs/platform-express';
import { describe, expect, it } from 'vitest';
import { normalizeIp } from '../auth/index.js';
import { clientAddressOf } from './client-address.js';

interface Express {
  readonly request: object;
  set(name: string, value: unknown): void;
  (req: IncomingMessage, res: unknown): void;
}

/** What the upgrade and a plain request with the same headers are each taken to come from. */
async function addresses(trust: unknown, forwarded: string | undefined) {
  const express = new ExpressAdapter().getInstance<Express>();
  express.set('trust proxy', trust);
  const address = clientAddressOf(express);
  let http: string | undefined;
  let upgrade: string | undefined;
  (
    express as unknown as { use(f: (req: { ip?: string }, res: { end(): void }) => void): void }
  ).use((req, res) => {
    http = normalizeIp(req.ip);
    res.end();
  });
  const server = createServer(express);
  server.on('upgrade', (req, socket) => {
    upgrade = address(req);
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  for (const extra of [{}, { connection: 'Upgrade', upgrade: 'websocket' }]) {
    const headers = {
      ...extra,
      ...(forwarded === undefined ? {} : { 'x-forwarded-for': forwarded }),
    };
    await new Promise<void>((resolve) => {
      httpRequest({ port, host: '127.0.0.1', headers, agent: false }, (res) => {
        res.resume();
        res.on('end', resolve);
      }).end();
    });
  }
  server.closeAllConnections();
  server.close();
  return { http, upgrade };
}

describe('the client address of an upgrade', () => {
  it.each<[unknown, string | undefined, string]>([
    [false, '203.0.113.7', '127.0.0.1'],
    [1, '198.51.100.1, 203.0.113.7', '203.0.113.7'],
    [2, '198.51.100.1, 203.0.113.7', '198.51.100.1'],
    [['127.0.0.1'], '203.0.113.7', '203.0.113.7'],
    [['10.0.0.0/8'], '203.0.113.7', '127.0.0.1'],
    [1, '2001:db8:1:2:aaaa::1', '2001:db8:1:2::'],
    [1, undefined, '127.0.0.1'],
    [1, 'not an address', '0.0.0.1'],
  ])('is HTTP req.ip with trust %j and %j', async (trust, forwarded, expected) => {
    expect(await addresses(trust, forwarded)).toEqual({ http: expected, upgrade: expected });
  });
});
