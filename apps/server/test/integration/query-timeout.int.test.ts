import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/common/config/config.js';
import { Database, queryableOf } from '../../src/db/database.js';
import { captureLogger, validEnv } from '../helpers.js';
import { Sandbox } from './sandbox.js';

/**
 * A database that stops answering (P1-37). The connections go through a proxy that can swallow
 * everything the server sends, so PostgreSQL's own timeouts cannot help the client.
 */
let sandbox: Sandbox;
let silent = false;
const sockets: Socket[] = [];
const proxy = createServer((client) => {
  const target = new URL(sandbox.appUrl());
  const server = connect(Number(target.port), target.hostname);
  sockets.push(client, server);
  client.on('data', (data) => server.write(data));
  server.on('data', (data) => {
    if (!silent) client.write(data);
  });
  client.on('close', () => server.destroy());
  server.on('close', () => client.destroy());
  client.on('error', () => server.destroy());
  server.on('error', () => client.destroy());
});

beforeAll(async () => {
  sandbox = await Sandbox.create();
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
});
afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  proxy.close();
  await sandbox.destroy();
});

/** One connection only, so that a connection that is not given back fails the next query. */
function open() {
  const url = new URL(sandbox.appUrl());
  url.port = String((proxy.address() as AddressInfo).port);
  const { logger, capture } = captureLogger();
  const config = loadConfig({
    ...validEnv,
    DATABASE_URL: url.toString(),
    DB_POOL_MAX: '1',
    DB_STATEMENT_TIMEOUT_MS: '1000',
    DB_CONNECT_TIMEOUT_MS: '2000',
  });
  return { db: Database.fromConfig(config, logger), capture };
}

const read = (db: Database) =>
  db.withTransaction({ isolation: 'read committed' }, (tx) => tx.db.execute(sql`SELECT 1`));

describe('a database that does not answer', () => {
  it('gives the connection of a transaction back, and the server works again after it', async () => {
    silent = false;
    const { db, capture } = open();
    try {
      await read(db);
      silent = true;
      const startedAt = Date.now();
      await expect(read(db)).rejects.toThrow();
      // statement_timeout (1 s) and the margin (5 s): one wait, not a second one for a ROLLBACK.
      expect(Date.now() - startedAt).toBeLessThan(9_000);
      expect(capture.text).toContain('database_query_unanswered');
      silent = false;
      await read(db);
    } finally {
      await db.close();
    }
  });

  it('gives the connection of a plain query and of a ping back', async () => {
    silent = false;
    const { db } = open();
    try {
      await queryableOf(db).query('SELECT 1');
      silent = true;
      expect(await db.ping(500)).toBe(false);
      silent = false;
      // Far sooner than the pool's own query timeout: the ping gave its connection up.
      expect(await db.ping(1500)).toBe(true);
      silent = true;
      await expect(queryableOf(db).query('SELECT 1')).rejects.toThrow('Query read timeout');
      silent = false;
      await queryableOf(db).query('SELECT 1');
    } finally {
      await db.close();
    }
  });

  it('lets PostgreSQL end a slow statement first, so that its error code is kept', async () => {
    silent = false;
    const { db, capture } = open();
    try {
      await expect(
        db.withTransaction({ isolation: 'read committed' }, (tx) =>
          tx.db.execute(sql`SELECT pg_sleep(3)`),
        ),
      ).rejects.toMatchObject({ code: '57014' });
      expect(capture.text).not.toContain('database_query_unanswered');
    } finally {
      await db.close();
    }
  });
});
