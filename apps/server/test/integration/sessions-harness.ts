import { randomUUID } from 'node:crypto';
import { Injectable, type DynamicModule } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request } from 'express';
import type { AuthenticatedPrincipal, PrincipalSource } from '../../src/auth/permissions/index.js';
import { sql } from 'drizzle-orm';
import type { Client } from 'pg';
import { createApiApp } from '../../src/bootstrap/run.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { Database } from '../../src/db/database.js';
import { DatabaseModule } from '../../src/db/database.module.js';
import type { Transaction } from '../../src/db/index.js';
import {
  SESSION_SETTINGS,
  SessionService,
  SessionsModule,
  type AccessTokenIssuer,
  type AccessTokenSubject,
  type IssuedAccessToken,
  type SessionAuditEntry,
  type SessionAuditPort,
  type SessionSettings,
} from '../../src/modules/sessions/index.js';
import { LOGGER } from '../../src/common/tokens.js';
import { captureLogger, testConfig, addressOf, type LogCapture } from '../helpers.js';
import type { Sandbox } from './sandbox.js';

export const ORIGIN = 'https://manager.example.com';
export const argon = '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** A stand-in for P1-14's signer: `sid.operator.authVersion`. Expiry is not modelled. */
@Injectable()
export class FakeTokens implements AccessTokenIssuer {
  readonly issued: AccessTokenSubject[] = [];
  failNext = false;

  issue(subject: AccessTokenSubject): Promise<IssuedAccessToken> {
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error('signer unavailable'));
    }
    this.issued.push(subject);
    return Promise.resolve({
      token: accessToken(subject.sessionId, subject.operatorId, subject.authVersion),
      expiresAt: new Date(Date.now() + 15 * 60_000),
    });
  }
}

/**
 * Reads the stand-in token of `FakeTokens`. Only the identity comes from it; the REAL permission
 * guard (P1-16) then checks the session, the operator and `auth_version` in the database, as in
 * production. Test-only: the production start-up refuses it.
 */
@Injectable()
export class FakePrincipalSource implements PrincipalSource {
  principalOf(request: Request): Promise<AuthenticatedPrincipal | undefined> {
    const header = request.headers.authorization;
    const token = typeof header === 'string' ? /^Bearer (\S+)$/.exec(header)?.[1] : undefined;
    const [sid, op, version, extra] = (token ?? '').split('.');
    const authVersion = Number(version);
    if (extra !== undefined || !UUID.test(sid ?? '') || !UUID.test(op ?? '')) {
      return Promise.resolve(undefined);
    }
    if (!Number.isInteger(authVersion)) return Promise.resolve(undefined);
    return Promise.resolve({ sessionId: sid as string, operatorId: op as string, authVersion });
  }
}

export const accessToken = (sid: string, operatorId: string, authVersion: number): string =>
  `${sid}.${operatorId}.${authVersion}`;

/** Writes the entry to the real `audit_log`, in the transaction it is given (what P1-11 does). */
export class SqlAudit implements SessionAuditPort {
  failNext = false;
  /** Every call fails until it is switched off again. */
  failAlways = false;

  async record(tx: Transaction, entry: SessionAuditEntry): Promise<void> {
    if (this.failNext || this.failAlways) {
      this.failNext = false;
      throw new Error('audit unavailable');
    }
    await tx.db.execute(sql`
      INSERT INTO audit_log (id, actor_type, actor_id, action, entity_type, entity_id, app, changes, reason, occurred_at)
      VALUES (${randomUUID()}, ${entry.actor.type}, ${entry.actor.id ?? null}, ${entry.action},
              ${entry.entity.type}, ${entry.entity.id}, ${entry.app},
              ${JSON.stringify(entry.changes ?? {})}::jsonb, ${entry.reason ?? null}, now())`);
  }
}

export class Harness {
  private constructor(
    readonly app: NestExpressApplication,
    readonly base: string,
    readonly capture: LogCapture,
    readonly tokens: FakeTokens,
    readonly audit: SqlAudit,
  ) {}

  static async start(
    sandbox: Sandbox,
    settings: Partial<SessionSettings> = {},
    extraModules: DynamicModule[] = [],
  ): Promise<Harness> {
    const { capture, logger } = captureLogger();
    const tokens = new FakeTokens();
    const audit = new SqlAudit();
    const database = DatabaseModule.register({ migrationsDir: defaultMigrationsDir() });
    const config = testConfig({ DATABASE_URL: sandbox.appUrl() });
    const app = await createApiApp(
      config,
      logger,
      [
        database,
        SessionsModule.register({
          settings: { allowedOrigins: [ORIGIN], minRotationSeconds: 0, ...settings },
          issuer: tokens,
          audit,
        }),
        ...extraModules,
      ],
      { principalSource: FakePrincipalSource },
    );
    await app.listen(0, '127.0.0.1');
    return new Harness(
      app,
      `http://127.0.0.1:${addressOf(app).port}/api/v1`,
      capture,
      tokens,
      audit,
    );
  }

  get database(): Database {
    return this.app.get(Database, { strict: false });
  }

  get service(): SessionService {
    return this.app.get(SessionService, { strict: false });
  }

  /**
   * A second service whose `onCall`-th transaction (1 = the first step of a refresh, 2 = the second) waits for `gate` after BEGIN: it starts early and does
   * its work late, like a request that is slow to reach the database.
   */
  gatedService(gate: Promise<void>, onCall = 1): SessionService {
    const real = this.database;
    let calls = 0;
    const gated = {
      withTransaction: (
        options: Parameters<Database['withTransaction']>[0],
        work: Parameters<Database['withTransaction']>[1],
      ) =>
        real.withTransaction(options, async (tx) => {
          calls += 1;
          if (calls === onCall) await gate;
          return work(tx);
        }),
    } as unknown as Database;
    return new SessionService(
      gated,
      this.audit,
      this.tokens,
      this.app.get(SESSION_SETTINGS, { strict: false }),
      this.app.get(LOGGER, { strict: false }),
    );
  }

  close(): Promise<void> {
    return this.app.close();
  }

  async call(
    method: string,
    path: string,
    options: { headers?: Record<string, string>; body?: unknown } = {},
  ): Promise<Reply> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...options.headers,
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      setCookies: res.headers.getSetCookie(),
      text,
      json: text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>),
    };
  }

  /** The web refresh call as a browser sends it. */
  refreshWeb(token: string | undefined, headers: Record<string, string> = {}): Promise<Reply> {
    return this.call('POST', '/auth/refresh', {
      headers: {
        origin: ORIGIN,
        'x-requested-with': 'club-web',
        ...(token === undefined ? {} : { cookie: `__Secure-club_refresh=${token}` }),
        ...headers,
      },
    });
  }

  refreshMobile(refreshToken: string): Promise<Reply> {
    return this.call('POST', '/auth/mobile/refresh', { body: { refreshToken } });
  }

  withBearer(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}` };
  }
}

export interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly setCookies: string[];
  readonly text: string;
  readonly json: Record<string, unknown> | undefined;
}

/** The token a `Set-Cookie` header carries. */
export function cookieToken(reply: Reply): string {
  const header = reply.setCookies.find((c) => c.startsWith('__Secure-club_refresh='));
  const value = header?.split(';')[0]?.slice('__Secure-club_refresh='.length);
  if (value === undefined || value === '') throw new Error('no refresh cookie in the reply');
  return value;
}

// -------------------------------------------------------------------------------------------
// Seeding through the superuser connection

export async function seedOperator(
  su: Client,
  options: { status?: 'active' | 'disabled'; mustChangePassword?: boolean } = {},
): Promise<string> {
  const id = randomUUID();
  await su.query(
    `INSERT INTO operators (id, username, display_name, password_hash, must_change_password)
     VALUES ($1, $2, 'Operator', $3, $4)`,
    [id, `u${id.slice(0, 8)}`, argon, options.mustChangePassword ?? false],
  );
  if (options.status === 'disabled') {
    await su.query(
      `UPDATE operators SET status = 'disabled', version = version + 1 WHERE id = $1`,
      [id],
    );
  }
  return id;
}

/** Gives the operator a permission set that holds the given keys (all branches). */
export async function seedAssignment(
  su: Client,
  operatorId: string,
  keys: string[],
): Promise<string> {
  const setId = randomUUID();
  await su.query(`INSERT INTO permission_sets (id, name) VALUES ($1, $2)`, [setId, `set ${setId}`]);
  for (const key of keys) {
    await su.query(
      `INSERT INTO permission_set_items (permission_set_id, permission_key) VALUES ($1, $2)`,
      [setId, key],
    );
  }
  const assignmentId = randomUUID();
  await su.query(
    `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id) VALUES ($1, $2, $3, NULL)`,
    [assignmentId, operatorId, setId],
  );
  return assignmentId;
}

export interface Family {
  readonly sessionId: string;
  readonly refreshToken: string;
  readonly operatorId: string;
  readonly authVersion: number;
  readonly access: string;
}

/** What P1-14's login does with this module: one transaction, one new family. */
export async function createFamily(
  h: Harness,
  operatorId: string,
  app: 'manager_web' | 'manager_mobile' = 'manager_web',
  deviceLabel?: string,
): Promise<Family> {
  const created = await h.database.withTransaction({ isolation: 'read committed' }, (tx) =>
    h.service.createFamily(tx, {
      operatorId,
      app,
      ...(deviceLabel === undefined ? {} : { deviceLabel }),
      maxLiveSessions: 1000,
    }),
  );
  return {
    sessionId: created.sessionId,
    refreshToken: created.refreshToken,
    operatorId,
    authVersion: created.authVersion,
    access: accessToken(created.sessionId, operatorId, created.authVersion),
  };
}

export async function sessionRow(su: Client, id: string): Promise<Record<string, unknown>> {
  const { rows } = await su.query(`SELECT * FROM operator_sessions WHERE id = $1`, [id]);
  return rows[0] as Record<string, unknown>;
}

export async function auditActions(su: Client, entityId: string): Promise<string[]> {
  const { rows } = await su.query(
    `SELECT action FROM audit_log WHERE entity_id = $1 ORDER BY occurred_at, id`,
    [entityId],
  );
  return rows.map((r) => (r as { action: string }).action);
}
