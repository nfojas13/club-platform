import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import type { Logger } from 'pino';
import type { AppConfig } from '../common/config/config.js';
import { parsePostgresUrl, pgConnection } from '../common/config/connection-url.js';
import type { Database } from './database.js';

/** The data side of the manager socket (ADR 0019): NOTIFY, LISTEN and the gateway's two reads. */

export const REALTIME_CHANNEL = 'club_realtime';
/** The live map's signals, sent by the triggers of migration 0015. */
export const MAP_CHANNEL = 'club_map';

export async function notifyRealtime(database: Database, payload: string): Promise<void> {
  await database.withTransaction({ isolation: 'read committed' }, (tx) =>
    tx.db.execute(sql`SELECT pg_notify(${REALTIME_CHANNEL}, ${payload})`),
  );
}

/** The branches among `ids` that exist. */
export function existingBranches(
  database: Database,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return Promise.resolve(new Set());
  return database.withTransaction({ isolation: 'read committed', readOnly: true }, async (tx) => {
    const result = await tx.db.execute(
      sql`SELECT id FROM branches WHERE id = ANY(${sql.param([...ids])}::uuid[])`,
    );
    return new Set((result.rows as { id: string }[]).map((row) => row.id));
  });
}

/** Why the session was revoked, or undefined when it was not (expired, or no such session). */
export function sessionRevocationReason(
  database: Database,
  sessionId: string,
  operatorId: string,
): Promise<string | undefined> {
  return database.withTransaction({ isolation: 'read committed', readOnly: true }, async (tx) => {
    const result = await tx.db.execute(sql`
        SELECT revoked_reason FROM operator_sessions
        WHERE id = ${sessionId} AND operator_id = ${operatorId} AND revoked_at IS NOT NULL`);
    const row = result.rows[0] as { revoked_reason: string | null } | undefined;
    return row?.revoked_reason ?? undefined;
  });
}

export type ListenClient = Pick<Client, 'connect' | 'query' | 'end' | 'on'>;

export interface ListenerHandlers {
  /** The connection is listening. Notifications sent before this are lost. */
  up(): void;
  /** The connection was lost: notifications are being missed until `up`. */
  down(): void;
  notification(payload: string, channel?: string): void;
}

export interface ListenerTimings {
  /** How often the connection is checked: a silently dead one would lose every notification. */
  readonly pingMs: number;
  readonly minBackoffMs: number;
  readonly maxBackoffMs: number;
}

const TIMINGS: ListenerTimings = { pingMs: 2_000, minBackoffMs: 500, maxBackoffMs: 10_000 };
const QUERY_TIMEOUT_MS = 2_000;

export function listenClient(config: AppConfig): ListenClient {
  return new Client({
    ...pgConnection(parsePostgresUrl(config.databaseUrl)),
    connectionTimeoutMillis: config.database.connectionTimeoutMs,
    query_timeout: QUERY_TIMEOUT_MS,
    keepAlive: true,
    application_name: 'club-server-listen',
  });
}

/** One dedicated connection that LISTENs, and connects again with backoff when it is lost. */
export class RealtimeListener {
  #client: ListenClient | undefined;
  #stopped = false;
  #attempt = 0;
  #retry: NodeJS.Timeout | undefined;
  #ping: NodeJS.Timeout | undefined;

  constructor(
    private readonly create: () => ListenClient,
    private readonly handlers: ListenerHandlers,
    private readonly logger: Logger,
    private readonly timings: ListenerTimings = TIMINGS,
  ) {}

  /** Makes the first attempt. A failure is not thrown: it is retried. */
  async start(): Promise<void> {
    if (this.#stopped) return;
    const client = this.create();
    this.#client = client;
    client.on('error', () => this.#lost(client));
    client.on('end', () => this.#lost(client));
    client.on('notification', (message) => {
      const { channel, payload } = message;
      if (this.#client !== client || payload === undefined) return;
      if (channel !== REALTIME_CHANNEL && channel !== MAP_CHANNEL) return;
      this.handlers.notification(payload, channel);
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${REALTIME_CHANNEL}`);
      await client.query(`LISTEN ${MAP_CHANNEL}`);
    } catch {
      this.#lost(client);
      return;
    }
    if (this.#client !== client) return;
    this.#attempt = 0;
    this.handlers.up();
    this.#schedulePing(client);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#retry);
    clearTimeout(this.#ping);
    const client = this.#client;
    this.#client = undefined;
    await client?.end().catch(() => undefined);
  }

  #schedulePing(client: ListenClient): void {
    this.#ping = setTimeout(() => {
      client.query('SELECT 1').then(
        () => {
          if (this.#client === client) this.#schedulePing(client);
        },
        () => this.#lost(client),
      );
    }, this.timings.pingMs);
  }

  #lost(client: ListenClient): void {
    if (this.#client !== client) return;
    this.#client = undefined;
    clearTimeout(this.#ping);
    void client.end().catch(() => undefined);
    this.logger.warn({ event: 'realtime_listen_lost' }, 'realtime listen connection lost');
    this.handlers.down();
    const wait = Math.min(
      this.timings.maxBackoffMs,
      this.timings.minBackoffMs * 2 ** this.#attempt,
    );
    this.#attempt += 1;
    this.#retry = setTimeout(() => void this.start(), wait);
  }
}
