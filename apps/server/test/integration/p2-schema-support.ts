import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { Sandbox, rowsOf, sqlStateOfFailure } from './sandbox.js';

/** Set-up shared by the P2-04 and P2-05 acceptance tests: a migrated database and row builders. */

export const UNIQUE = '23505';
export const FK = '23503';
export const CHECK = '23514';
export const NOT_NULL = '23502';
export const DENIED = '42501';

export const argon = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest();

/** A setup key in the written form of ADR 0027, and what the server may store of it. */
export function setupKey() {
  const bytes = randomBytes(32);
  const hash = sha256(bytes);
  return {
    text: bytes.toString('base64url'),
    hash: hash.toString('hex'),
    keyId: sha256(hash).toString('hex').slice(0, 16),
  };
}

let macCounter = 0;
/** A new locally administered unicast address. */
export function mac(): string {
  const n = ++macCounter;
  return `02:00:00:00:${[n >> 8, n & 255].map((b) => b.toString(16).padStart(2, '0')).join(':')}`;
}

export class Db {
  #numbers = 0;

  private constructor(readonly sandbox: Sandbox) {}

  static async create(): Promise<Db> {
    const sandbox = await Sandbox.create();
    await sandbox.migrate(defaultMigrationsDir());
    return new Db(sandbox);
  }

  app<T>(work: (c: Client) => Promise<T>): Promise<T> {
    return this.sandbox.as(this.sandbox.appUrl(), work);
  }
  migrator<T>(work: (c: Client) => Promise<T>): Promise<T> {
    return this.sandbox.as(this.sandbox.migratorUrl(), work);
  }
  super<T>(work: (c: Client) => Promise<T>): Promise<T> {
    return this.sandbox.as(this.sandbox.superUrl(), work);
  }

  /** Rows of a statement run as the application role, which is what the server is. */
  rows(text: string, values?: unknown[]): Promise<Record<string, unknown>[]> {
    return this.app((c) => rowsOf(c, text, values));
  }

  /** SQLSTATE of a statement run as the application role; undefined when it succeeded. */
  state(text: string, values?: unknown[]): Promise<string | undefined> {
    return this.app((c) => sqlStateOfFailure(c.query(text, values)));
  }

  insertSql(table: string, row: Record<string, unknown>): [string, unknown[]] {
    const keys = Object.keys(row);
    return [
      `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row),
    ];
  }

  async insert(table: string, row: Record<string, unknown>): Promise<void> {
    const [text, values] = this.insertSql(table, row);
    await this.rows(text, values);
  }

  tryInsert(table: string, row: Record<string, unknown>): Promise<string | undefined> {
    return this.state(...this.insertSql(table, row));
  }

  async branch(): Promise<string> {
    const id = randomUUID();
    await this.insert('branches', { id, code: `B${++this.#numbers}`, name: 'Branch' });
    return id;
  }

  async operator(): Promise<string> {
    const id = randomUUID();
    await this.insert('operators', {
      id,
      username: `op${++this.#numbers}`,
      display_name: 'Operator',
      password_hash: argon,
    });
    return id;
  }

  stationRow(branchId: string, more: Record<string, unknown> = {}) {
    const number = ++this.#numbers;
    return { id: randomUUID(), branch_id: branchId, number, name: `PC-${number}`, ...more };
  }

  async station(branchId: string, more: Record<string, unknown> = {}): Promise<string> {
    const row = this.stationRow(branchId, more);
    await this.insert('stations', row);
    return row.id;
  }

  async device(branchId: string, more: Record<string, unknown> = {}): Promise<string> {
    const id = randomUUID();
    await this.insert('devices', { id, branch_id: branchId, mac_address: mac(), ...more });
    return id;
  }

  async hostGroup(branchId: string): Promise<string> {
    const id = randomUUID();
    await this.insert('host_groups', { id, branch_id: branchId, name: `Zone ${++this.#numbers}` });
    return id;
  }

  async layout(branchId: string): Promise<string> {
    const id = randomUUID();
    await this.insert('layouts', { id, branch_id: branchId, name: `Floor ${++this.#numbers}` });
    return id;
  }

  memberRow(branchId: string, more: Record<string, unknown> = {}) {
    const n = ++this.#numbers;
    return {
      id: randomUUID(),
      home_branch_id: branchId,
      kind: 'member',
      username: `member${n}`,
      display_name: `Member ${n}`,
      password_hash: argon,
      consent_at: new Date(),
      ...more,
    };
  }

  async member(branchId: string, more: Record<string, unknown> = {}): Promise<string> {
    const row = this.memberRow(branchId, more);
    await this.insert('customers', row);
    return row.id;
  }

  sessionRow(
    branchId: string,
    stationId: string,
    customerId: string,
    more: Record<string, unknown> = {},
  ) {
    return {
      id: randomUUID(),
      branch_id: branchId,
      station_id: stationId,
      customer_id: customerId,
      started_by: 'pc',
      boot_id: randomUUID(),
      ...more,
    };
  }

  async session(branchId: string, stationId: string, customerId: string): Promise<string> {
    const row = this.sessionRow(branchId, stationId, customerId);
    await this.insert('sessions', row);
    return row.id;
  }

  async end(sessionId: string, reason = 'signed_out'): Promise<void> {
    await this.rows(
      `UPDATE sessions SET status = 'ended', ended_at = now(), end_reason = $2, pending_since = NULL WHERE id = $1`,
      [sessionId, reason],
    );
  }

  destroy(): Promise<void> {
    return this.sandbox.destroy();
  }
}
