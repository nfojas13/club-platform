import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client, Pool, type PoolClient } from 'pg';
import { Secret } from '../../src/common/secret.js';
import { bootstrapRoles } from '../../src/db/roles/bootstrap.js';
import { migrate, type MigrateResult } from '../../src/db/migrations/runner.js';
import type { BootstrapConfig } from '../../src/db/config.js';
import { connectClient, retryLocalPortClash } from './connect.js';
import { runId, serverTarget } from './env.js';

let counter = 0;

/** Polls for the advisory lock and gives up after two minutes, so a stuck run cannot hang the others. */
async function acquireBootstrapLock(client: Client): Promise<void> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [
      BOOTSTRAP_LOCK_KEY,
    ]);
    if ((rows[0] as { ok: boolean }).ok) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for the bootstrap lock');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Arbitrary constant shared by every test run on this PostgreSQL server. */
const BOOTSTRAP_LOCK_KEY = 7_160_001;

const url = (host: string, port: number, user: string, password: string, database: string) =>
  `postgres://${user}:${password}@${host}:${port}/${database}`;

/**
 * A database and roles of its own, created through the real published port and removed by
 * `destroy()`. Roles are cluster-wide, so the sandbox has roles of its own too, and never touches
 * the roles or the data of the development database.
 */
export class Sandbox {
  readonly database: string;
  readonly appRole: string;
  readonly migratorRole: string;
  readonly outsiderRole: string;
  readonly appPassword = randomBytes(20).toString('hex');
  readonly migratorPassword = randomBytes(20).toString('hex');
  readonly outsiderPassword = randomBytes(20).toString('hex');
  readonly dirs: string[] = [];
  /** Superuser connections that `as` reuses, one pool for each URL. */
  readonly #superPools = new Map<string, Pool>();

  private constructor(readonly id: string) {
    const prefix = `${runId()}_${id}`;
    this.database = `club_it_${prefix}`;
    this.appRole = `it${prefix}_app`;
    this.migratorRole = `it${prefix}_mig`;
    this.outsiderRole = `it${prefix}_out`;
  }

  static async create(options: { bootstrap?: boolean } = {}): Promise<Sandbox> {
    const sandbox = new Sandbox(String(++counter));
    const admin = await sandbox.superClient('postgres');
    try {
      await admin.query(`CREATE DATABASE ${sandbox.database}`);
    } finally {
      await admin.end();
    }
    if (options.bootstrap !== false) await sandbox.bootstrap();
    return sandbox;
  }

  get target() {
    return serverTarget();
  }

  bootstrapConfig(overrides: { appPassword?: string } = {}): BootstrapConfig {
    const target = serverTarget();
    return {
      host: target.host,
      port: target.port,
      database: this.database,
      superuser: target.superuser,
      superuserPassword: new Secret(target.superuserPassword),
      app: { role: this.appRole, password: new Secret(overrides.appPassword ?? this.appPassword) },
      migrator: { role: this.migratorRole, password: new Secret(this.migratorPassword) },
    };
  }

  /**
   * Test harness only. bootstrapRoles revokes rights on the shared "postgres" database, and two
   * test runs doing that at once fail with "tuple concurrently updated". An advisory lock (taken in
   * the "postgres" database, released when its connection ends) serializes runs that share this
   * harness, and a retry covers runs whose copy of the harness has no lock yet.
   */
  async bootstrap(overrides: { appPassword?: string } = {}): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const lock = await this.superClient('postgres');
      try {
        await acquireBootstrapLock(lock);
        await bootstrapRoles(this.bootstrapConfig(overrides));
        return;
      } catch (err) {
        const message =
          err instanceof Error
            ? `${err.message} ${err.cause instanceof Error ? err.cause.message : ''}`
            : '';
        if (attempt >= 8 || !message.includes('tuple concurrently updated')) throw err;
        await new Promise((resolve) => setTimeout(resolve, 100 * attempt + Math.random() * 200));
      } finally {
        await lock.end();
      }
    }
  }

  appUrl(password = this.appPassword): string {
    const t = serverTarget();
    return url(t.host, t.port, this.appRole, password, this.database);
  }

  migratorUrl(): string {
    const t = serverTarget();
    return url(t.host, t.port, this.migratorRole, this.migratorPassword, this.database);
  }

  superUrl(): string {
    const t = serverTarget();
    return url(t.host, t.port, t.superuser, t.superuserPassword, this.database);
  }

  /** A connection as the superuser, for set-up and for looking at the state only. */
  async superClient(database = this.database): Promise<Client> {
    const t = serverTarget();
    return connectClient({
      host: t.host,
      port: t.port,
      user: t.superuser,
      password: t.superuserPassword,
      database,
    });
  }

  async connect(url: string): Promise<Client> {
    return connectClient({ connectionString: url });
  }

  /**
   * Runs `work` on a connection of the given URL that no one else is using.
   *
   * The application and migration roles get a new connection every time: what happens at login is
   * part of what the tests look at. The superuser only sets up and looks at the state, thousands of
   * times in a run, so its connections are reused. Opening one for each look left so many
   * TIME_WAIT entries behind on Windows that connects now and then failed with EADDRINUSE.
   */
  async as<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
    if (url === this.superUrl()) return this.#asSuperuser(url, work);
    const client = await this.connect(url);
    try {
      return await work(client);
    } finally {
      await client.end();
    }
  }

  async #asSuperuser<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
    let pool = this.#superPools.get(url);
    if (pool === undefined) {
      pool = new Pool({ connectionString: url, idleTimeoutMillis: 60_000, allowExitOnIdle: true });
      // An idle connection that the server ends is dropped by the pool; this stops a crash.
      pool.on('error', () => undefined);
      this.#superPools.set(url, pool);
    }
    const from = pool;
    const client: PoolClient = await retryLocalPortClash(() => from.connect());
    let reusable = false;
    try {
      const result = await work(client);
      try {
        // The next caller must find a session like a new one: no open transaction, setting, lock
        // or temporary table.
        await client.query('ROLLBACK');
        await client.query('DISCARD ALL');
        reusable = true;
      } catch {
        // The connection was ended by the work: it is thrown away.
      }
      return result;
    } finally {
      client.release(!reusable);
    }
  }

  /** A folder of migration files that is removed with the sandbox. */
  async migrationsDir(files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'club-it-migrations-'));
    this.dirs.push(dir);
    await this.writeFiles(dir, files);
    return dir;
  }

  async writeFiles(dir: string, files: Record<string, string>): Promise<void> {
    for (const [name, sql] of Object.entries(files)) await writeFile(path.join(dir, name), sql);
  }

  migrate(dir: string, lockTimeoutMs?: number): Promise<MigrateResult> {
    return migrate({
      url: new Secret(this.migratorUrl()),
      dir,
      appRole: this.appRole,
      ...(lockTimeoutMs === undefined ? {} : { lockTimeoutMs }),
    });
  }

  /** Number of open connections of one role to the sandbox database. */
  async connections(role: string): Promise<number> {
    const admin = await this.superClient('postgres');
    try {
      const { rows } = await admin.query(
        'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND usename = $2',
        [this.database, role],
      );
      return (rows[0] as { n: number }).n;
    } finally {
      await admin.end();
    }
  }

  async destroy(): Promise<void> {
    await Promise.all([...this.#superPools.values()].map((pool) => pool.end()));
    this.#superPools.clear();
    const admin = await this.superClient('postgres');
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${this.database} WITH (FORCE)`);
      for (const role of [this.appRole, this.migratorRole, this.outsiderRole]) {
        await admin.query(`DROP ROLE IF EXISTS ${role}`);
      }
    } finally {
      await admin.end();
    }
    await Promise.all(this.dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  }
}

/** The rows of a query, typed. */
export async function rowsOf(
  client: Client,
  text: string,
  values?: unknown[],
): Promise<Record<string, unknown>[]> {
  return (await client.query(text, values)).rows as Record<string, unknown>[];
}

/** Code of a failed query: the SQLSTATE, or undefined when the promise resolved. */
export async function sqlStateOfFailure(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return (err as { code?: string }).code ?? 'no-code';
  }
}
