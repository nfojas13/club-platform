import { randomBytes, randomUUID } from 'node:crypto';
import type { DynamicModule, Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { PermissionKey } from '@club/contracts';
import { hash } from '@node-rs/argon2';
import type { ContractOperation } from '../../src/auth/permissions/contract-operations.js';
import { createApiApp, createInternalApp } from '../../src/bootstrap/run.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { DatabaseModule } from '../../src/db/database.module.js';
import { HealthService } from '../../src/modules/health/index.js';
import { AuditModule } from '../../src/modules/audit/index.js';
import {
  AccessTokenPrincipalSource,
  AuthModule,
  loadAuthConfig,
} from '../../src/modules/auth/index.js';
import { PlacesModule } from '../../src/modules/places/index.js';
import { LiveMapModule } from '../../src/modules/live-map/index.js';
import { MembersModule } from '../../src/modules/members/index.js';
import {
  DevicesModule,
  loadDevicesConfig,
  type DevicesConfig,
} from '../../src/modules/devices/index.js';
import { OperatorsModule } from '../../src/modules/operators/index.js';
import { OrganizationModule } from '../../src/modules/organization/index.js';
import { RealtimeModule } from '../../src/modules/realtime/index.js';
import { addressOf, captureLogger, testConfig, type LogCapture } from '../helpers.js';
import { rowsOf, Sandbox } from './sandbox.js';

/**
 * The integration test harness (P1-32): the real API, wired as `runApi` wires it (real tokens, real
 * permission guard, no fake principal), on a database of its own.
 *
 * THE LIMIT OF THE CLOCK. `TestClock` is what the server's injected clocks (AUTH_CLOCK and
 * AUDIT_CLOCK) read: access token issue and expiry, audit `occurred_at`, and the auth services'
 * own time checks. It does NOT move PostgreSQL's `now()`, which decides session expiry, temporary
 * password expiry, login throttle windows, outbox leases and idempotency expiry, nor the
 * `performance.now()` timers of the realtime gateway. For database time, move the stored rows into
 * the past instead (`ageSessions`, `expireTemporaryPassword`, or your own superuser SQL).
 */

export const PASSWORD = 'correct horse battery staple';
const ARGON = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };

/** A clock that stands still until a test moves it. */
export class TestClock {
  #time: number;

  constructor(start = new Date()) {
    this.#time = start.getTime();
  }

  readonly now = (): Date => new Date(this.#time);

  set(time: Date): void {
    this.#time = time.getTime();
  }

  advance(ms: number): void {
    this.#time += ms;
  }
}

export interface Assignment {
  readonly permissions: readonly PermissionKey[];
  /** Left out: all branches. */
  readonly branchId?: string;
}

export interface OperatorOptions {
  readonly assignments?: readonly Assignment[];
  readonly mustChangePassword?: boolean;
}

export interface TestOperator {
  readonly id: string;
  readonly username: string;
}

export interface SignedIn extends TestOperator {
  readonly token: string;
}

export interface ApiReply {
  readonly status: number;
  readonly text: string;
  /** Only for a JSON body; `text` has any other (metrics are plain text). */
  readonly json: Record<string, unknown> | undefined;
  readonly headers: Headers;
}

export interface HarnessOptions {
  readonly extraModules?: readonly (Type | DynamicModule)[];
  /** Only for test-only routes: replaces the contract of the start-up check. */
  readonly contract?: readonly ContractOperation[];
  /** Settings of adding PCs, such as a lower limit of new PCs. */
  readonly pcConfig?: Partial<DevicesConfig>;
  /** Added to the auth settings, such as the allowed origins of the web refresh. */
  readonly authEnv?: Readonly<Record<string, string>>;
}

export class ApiHarness {
  #names = 0;

  private constructor(
    readonly sandbox: Sandbox,
    readonly app: NestExpressApplication,
    /** `http://127.0.0.1:<port>/api/v1` */
    readonly base: string,
    readonly clock: TestClock,
    readonly capture: LogCapture,
    private readonly passwordHash: string,
    readonly internalApp: NestExpressApplication,
    /** As `base`, for the internal listener: health and metrics (ADR 0017). */
    readonly internalBase: string,
  ) {}

  static async start(options: HarnessOptions = {}): Promise<ApiHarness> {
    const sandbox = await Sandbox.create();
    try {
      await sandbox.migrate(defaultMigrationsDir());
      const clock = new TestClock();
      const { capture, logger } = captureLogger();
      const key = () => randomBytes(48).toString('base64');
      const auth = loadAuthConfig({
        NODE_ENV: 'test',
        TRUST_PROXY: 'false',
        AUTH_JWT_SIGNING_KEY: key(),
        AUTH_IDENTIFIER_HMAC_KEY: key(),
        AUTH_ARGON2_MEMORY_KIB: String(ARGON.memoryCost),
        AUTH_ARGON2_TIME_COST: String(ARGON.timeCost),
        AUTH_REFRESH_MIN_ROTATION_SECONDS: '0',
        ...options.authEnv,
      });
      const config = testConfig({
        DATABASE_URL: sandbox.appUrl(),
        IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
      });
      const app = await createApiApp(
        config,
        logger,
        [
          DatabaseModule.register({ migrationsDir: defaultMigrationsDir() }),
          AuditModule.register({ clock: clock.now }),
          AuthModule.register({ config: auth, clock: clock.now, sleep: () => Promise.resolve() }),
          OperatorsModule.register(),
          OrganizationModule.register(),
          MembersModule.register(),
          PlacesModule.register(),
          DevicesModule.register({
            config: {
              ...loadDevicesConfig({ PC_SERVER_NAME: 'club.example.test' }),
              // No timer for lost connections (P2-12): it would change sessions under a test that
              // waits. Call `LostSessions.runOnce`, or set `lostSessions` in `pcConfig`.
              lostSessions: { intervalMs: 0, maxGapMs: 15_000 },
              ...options.pcConfig,
            },
          }),
          LiveMapModule.register(),
          RealtimeModule.register({ allowedOrigins: [] }),
          ...(options.extraModules ?? []),
        ],
        {
          principalSource: AccessTokenPrincipalSource,
          ...(options.contract === undefined ? {} : { contract: options.contract }),
        },
      );
      await app.listen(0, '127.0.0.1');
      const base = `http://127.0.0.1:${addressOf(app).port}/api/v1`;
      const internal = await createInternalApp(config, logger, app.get(HealthService));
      await internal.listen(0, '127.0.0.1');
      return new ApiHarness(
        sandbox,
        app,
        base,
        clock,
        capture,
        await hash(PASSWORD, ARGON),
        internal,
        `http://127.0.0.1:${addressOf(internal).port}/api/v1`,
      );
    } catch (err) {
      await sandbox.destroy();
      throw err;
    }
  }

  async close(): Promise<void> {
    await this.app.close();
    await this.internalApp.close();
    await this.sandbox.destroy();
  }

  /** SQL as the superuser: for set-up and for looking at the state only. */
  query(text: string, values?: unknown[]): Promise<Record<string, unknown>[]> {
    return this.sandbox.as(this.sandbox.superUrl(), (c) => rowsOf(c, text, values));
  }

  async #insert(text: string, values: unknown[] = []): Promise<string> {
    const [row] = await this.query(`${text} RETURNING id`, values);
    return row?.id as string;
  }

  #name(prefix: string): string {
    return `${prefix}${++this.#names}`;
  }

  createBranch(status: 'active' | 'archived' = 'active'): Promise<string> {
    const code = this.#name('BR');
    return this.#insert(
      'INSERT INTO branches (id, code, name, status) VALUES (uuidv7(), $1, $1, $2)',
      [code, status],
    );
  }

  async createPermissionSet(permissions: readonly PermissionKey[]): Promise<string> {
    const id = await this.#insert('INSERT INTO permission_sets (id, name) VALUES (uuidv7(), $1)', [
      this.#name('set'),
    ]);
    await this.query(
      `INSERT INTO permission_set_items (permission_set_id, permission_key)
       SELECT $1, unnest($2::text[])`,
      [id, [...permissions]],
    );
    return id;
  }

  async createOperator(options: OperatorOptions = {}): Promise<TestOperator> {
    const username = this.#name('op');
    const id = await this.#insert(
      `INSERT INTO operators (id, username, display_name, password_hash, must_change_password)
       VALUES (uuidv7(), $1, $1, $2, $3)`,
      [username, this.passwordHash, options.mustChangePassword ?? false],
    );
    // Inserted by SQL, so this can create states the API refuses (such as an organization key for one branch).
    for (const { permissions, branchId } of options.assignments ?? []) {
      await this.query(
        `INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id)
         VALUES (uuidv7(), $1, $2, $3)`,
        [id, await this.createPermissionSet(permissions), branchId ?? null],
      );
    }
    return { id, username };
  }

  /** Signs in through `POST /auth/login`, like the web app. */
  async signIn(operator: TestOperator): Promise<SignedIn> {
    const reply = await this.request('POST', '/auth/login', {
      body: { username: operator.username, password: PASSWORD },
    });
    if (reply.status !== 200) throw new Error(`sign-in failed: ${reply.status} ${reply.text}`);
    return { ...operator, token: reply.json?.accessToken as string };
  }

  async signedInOperator(options: OperatorOptions = {}): Promise<SignedIn> {
    return this.signIn(await this.createOperator(options));
  }

  async request(
    method: string,
    path: string,
    options: {
      token?: string;
      body?: unknown;
      headers?: Record<string, string>;
      /** Which listener to call. Left out: the public one. */
      listener?: 'internal';
    } = {},
  ): Promise<ApiReply> {
    const base = options.listener === 'internal' ? this.internalBase : this.base;
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
        ...(method === 'GET' ? {} : { 'idempotency-key': randomUUID() }),
        ...options.headers,
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await res.text();
    const isJson = text !== '' && (res.headers.get('content-type') ?? '').includes('json');
    return {
      status: res.status,
      text,
      json: isJson ? (JSON.parse(text) as Record<string, unknown>) : undefined,
      headers: res.headers,
    };
  }

  /**
   * Makes the operator's sessions `ms` older, as the database sees it. The guards that stop session
   * times from moving backwards are off inside this one transaction of the throwaway database.
   */
  async ageSessions(operatorId: string, ms: number): Promise<void> {
    const guards = ['operator_sessions_guard', 'operator_sessions_immutable'];
    await this.sandbox.as(this.sandbox.superUrl(), async (c) => {
      await c.query('BEGIN');
      for (const t of guards) await c.query(`ALTER TABLE operator_sessions DISABLE TRIGGER ${t}`);
      await c.query(
        `UPDATE operator_sessions SET created_at = created_at - d, last_used_at = last_used_at - d,
           expires_at = expires_at - d, absolute_expires_at = absolute_expires_at - d
         FROM (SELECT make_interval(secs => $2) AS d) AS shift WHERE operator_id = $1`,
        [operatorId, ms / 1000],
      );
      for (const t of guards) {
        await c.query(`ALTER TABLE operator_sessions ENABLE ALWAYS TRIGGER ${t}`);
      }
      await c.query('COMMIT');
    });
  }

  /** For an operator created with `mustChangePassword`: the temporary password is now expired. */
  async expireTemporaryPassword(operatorId: string): Promise<void> {
    await this.query(
      `UPDATE operators SET must_change_by = now() - interval '1 minute' WHERE id = $1`,
      [operatorId],
    );
  }
}
