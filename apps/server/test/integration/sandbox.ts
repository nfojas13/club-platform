import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { Secret } from '../../src/common/secret.js';
import { bootstrapRoles } from '../../src/db/roles/bootstrap.js';
import { migrate, type MigrateResult } from '../../src/db/migrations/runner.js';
import type { BootstrapConfig } from '../../src/db/config.js';
import { runId, serverTarget } from './env.js';

let counter = 0;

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

  bootstrap(overrides: { appPassword?: string } = {}): Promise<void> {
    return bootstrapRoles(this.bootstrapConfig(overrides));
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
    const client = new Client({
      host: t.host,
      port: t.port,
      user: t.superuser,
      password: t.superuserPassword,
      database,
    });
    await client.connect();
    return client;
  }

  async connect(url: string): Promise<Client> {
    const client = new Client({ connectionString: url });
    await client.connect();
    return client;
  }

  /** Runs `work` on a connection of the given URL, and closes it. */
  async as<T>(url: string, work: (client: Client) => Promise<T>): Promise<T> {
    const client = await this.connect(url);
    try {
      return await work(client);
    } finally {
      await client.end();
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
