// Harness of the P1-21 acceptance tests: the API as production wires it (with a captured log), the
// real worker and a real PostgreSQL sandbox. Written from the criteria, ADR 0019 and the contract.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { hash } from '@node-rs/argon2';
import type { INestApplication } from '@nestjs/common';
import { MANAGER_SOCKET_PATH } from '@club/contracts';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { expect } from 'vitest';
import { WebSocket } from 'ws';
import { createApiApp, runWorker, type RunningWorker } from '../../src/bootstrap/run.js';
import { loadConfig } from '../../src/common/config/config.js';
import { defaultMigrationsDir } from '../../src/db/constants.js';
import { DatabaseModule } from '../../src/db/index.js';
import { AuditModule } from '../../src/modules/audit/index.js';
import {
  AccessTokenPrincipalSource,
  AccessTokenService,
  AuthModule,
  loadAuthConfig,
} from '../../src/modules/auth/index.js';
import { OperatorsModule } from '../../src/modules/operators/index.js';
import { OrganizationModule } from '../../src/modules/organization/index.js';
import { RealtimeModule } from '../../src/modules/realtime/index.js';
import type { RealtimeModuleOptions } from '../../src/modules/realtime/realtime.module.js';
import { addressOf, captureLogger, validEnv, type LogCapture } from '../helpers.js';
import { Sandbox, rowsOf } from './sandbox.js';

export const ORIGIN = 'https://manager.example.com';
export const PASSWORD = 'Accept-Passw0rd-7731';

// ------------------------------------------------------------------ contract validation

const schema = (name: string) =>
  JSON.parse(
    fs.readFileSync(
      new URL(`../../../../packages/contracts/schemas/${name}`, import.meta.url),
      'utf8',
    ),
  ) as { $id: string; $defs: Record<string, unknown> };

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);
ajv.addSchema(schema('common.schema.json'));
const events = schema('events.schema.json');
ajv.addSchema(events);

const EVENT_DEFS: Record<string, string> = {
  'connection.authenticated': 'ConnectionAuthenticatedEvent',
  'connection.heartbeat': 'ConnectionHeartbeatEvent',
  'connection.error': 'ConnectionErrorEvent',
  'subscription.updated': 'SubscriptionUpdatedEvent',
  'operator_session.revoked': 'OperatorSessionRevokedEvent',
  'branch.updated': 'BranchUpdatedEvent',
};

export function contractErrors(message: { type?: string }): string | undefined {
  const def = EVENT_DEFS[message.type ?? ''];
  if (def === undefined) return `unknown type ${message.type ?? '(none)'}`;
  const validate = ajv.getSchema(`${events.$id}#/$defs/${def}`) as ValidateFunction;
  return validate(message) ? undefined : JSON.stringify(validate.errors);
}

// ------------------------------------------------------------------ socket client

export interface Message {
  readonly id: string;
  readonly type: string;
  readonly v: number;
  readonly branchId?: string;
  readonly data: Record<string, unknown>;
}

const open: Client[] = [];
/** Every server message of the run that does not match the contract. */
export const violations: string[] = [];

export class Client {
  readonly messages: Message[] = [];
  readonly closed: Promise<{ code: number; at: number }>;
  closeCode: number | undefined;
  #read = 0;
  #wake: (() => void)[] = [];

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const message = JSON.parse((data as Buffer).toString('utf8')) as Message;
      const problem = contractErrors(message);
      if (problem !== undefined) violations.push(`${message.type}: ${problem}`);
      this.messages.push(message);
      this.#wake.splice(0).forEach((wake) => wake());
    });
    socket.on('error', () => undefined);
    this.closed = new Promise((resolve) =>
      socket.once('close', (code) => {
        this.closeCode = code;
        resolve({ code, at: Date.now() });
        this.#wake.splice(0).forEach((wake) => wake());
      }),
    );
  }

  static open(port: number, headers: Record<string, string> = { origin: ORIGIN }): Promise<Client> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${MANAGER_SOCKET_PATH}`, { headers });
    const client = new Client(socket);
    open.push(client);
    return new Promise((resolve, reject) => {
      socket.once('open', () => resolve(client));
      socket.once('error', reject);
    });
  }

  static async closeAll(): Promise<void> {
    const all = open.splice(0);
    all.forEach((c) => c.socket.terminate());
    await Promise.all(all.map((c) => c.closed));
    // Give the server a moment to see the ends of the connections.
    await sleep(200);
  }

  send(message: unknown): void {
    this.socket.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  async next(timeoutMs = 6_000): Promise<Message> {
    const until = Date.now() + timeoutMs;
    while (this.messages.length <= this.#read) {
      const left = until - Date.now();
      if (left <= 0) throw new Error(`no message arrived (close code ${this.closeCode})`);
      if (this.closeCode !== undefined) throw new Error(`closed with ${this.closeCode}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.#wake.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.messages[this.#read++] as Message;
  }

  /** The messages that were not taken with `next`. */
  unread(): Message[] {
    return this.messages.slice(this.#read);
  }

  authenticate(accessToken: string): Promise<Message> {
    this.send({ type: 'authenticate', accessToken });
    return this.next();
  }

  subscribe(topics: string[], requestId: string = randomUUID()): Promise<Message> {
    this.send({ type: 'subscribe', requestId, topics });
    return this.next();
  }

  /** Round trip: everything the server sent before the answer has arrived. */
  async ping(): Promise<Message[]> {
    const before: Message[] = [];
    this.send({ type: 'heartbeat' });
    for (;;) {
      const message = await this.next();
      if (message.type === 'connection.heartbeat') return before;
      before.push(message);
    }
  }

  async closeCodeWithin(ms: number): Promise<number | 'still open'> {
    return Promise.race([
      this.closed.then((c) => c.code),
      sleep(ms).then(() => 'still open' as const),
    ]);
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The HTTP status of a refused upgrade, or 'opened'. */
export function refusal(port: number, path: string, headers: Record<string, string> = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  return new Promise<number | 'opened' | 'reset'>((resolve) => {
    socket.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      socket.terminate();
    });
    socket.once('open', () => {
      resolve('opened');
      socket.terminate();
    });
    socket.on('error', () => resolve('reset'));
  });
}

// ------------------------------------------------------------------ a database that can fail

/** A TCP relay in front of PostgreSQL: it can freeze (slow database) or refuse new connections. */
export async function dbProxy(targetPort: number) {
  const sockets = new Set<Socket>();
  let frozen = false;
  let refusing = false;
  const server = createServer((client) => {
    if (refusing) {
      client.destroy();
      return;
    }
    const upstream = connect(targetPort, '127.0.0.1');
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(from);
      from.on('data', (chunk) => to.write(chunk));
      from.on('error', () => undefined);
      from.on('close', () => {
        sockets.delete(from);
        to.destroy();
      });
      if (frozen) from.pause();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    port: address.port,
    freeze() {
      frozen = true;
      sockets.forEach((s) => s.pause());
    },
    thaw() {
      frozen = false;
      sockets.forEach((s) => s.resume());
    },
    refuseNew(value: boolean) {
      refusing = value;
    },
    async close() {
      sockets.forEach((s) => s.destroy());
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// ------------------------------------------------------------------ the stack

export interface Api {
  readonly app: INestApplication;
  readonly port: number;
  readonly capture: LogCapture;
  readonly tokens: AccessTokenService;
  close(): Promise<void>;
}

export interface SignedIn {
  readonly operatorId: string;
  readonly sessionId: string;
  readonly setId: string;
  readonly assignmentId: string;
  readonly authVersion: number;
  readonly token: string;
  readonly username: string;
}

export class Stack {
  readonly signedTokens: string[] = [];
  #counter = 0;
  #workers: RunningWorker[] = [];
  #apis: Api[] = [];
  #ownerSetId = '';
  #hash = '';
  readonly env: Record<string, string>;

  private constructor(
    readonly sandbox: Sandbox,
    env: Record<string, string>,
  ) {
    this.env = env;
  }

  static async start(options: { worker?: boolean } = {}): Promise<Stack> {
    const sandbox = await Sandbox.create();
    await sandbox.migrate(defaultMigrationsDir());
    const stack = new Stack(sandbox, {
      ...validEnv,
      DATABASE_URL: sandbox.appUrl(),
      NODE_ENV: 'test',
      LOG_LEVEL: 'debug',
      IDEMPOTENCY_HMAC_KEY: randomBytes(32).toString('base64'),
      AUTH_JWT_SIGNING_KEY: randomBytes(32).toString('base64'),
      AUTH_IDENTIFIER_HMAC_KEY: randomBytes(32).toString('base64'),
      AUTH_ARGON2_MEMORY_KIB: '19456',
      AUTH_ARGON2_TIME_COST: '2',
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      AUTH_REFRESH_MIN_ROTATION_SECONDS: '0',
    });
    await stack.q("INSERT INTO organization (id, name) VALUES (uuidv7(), 'Pixel Arena')");
    const owner = await stack.q("SELECT id FROM permission_sets WHERE system_key = 'owner'");
    stack.#ownerSetId = owner[0]?.id as string;
    stack.#hash = await hash(PASSWORD, { memoryCost: 19_456, timeCost: 2, parallelism: 1 });
    if (options.worker !== false) await stack.startWorker();
    return stack;
  }

  async startWorker(): Promise<void> {
    const proc = { on: () => undefined, exit: () => undefined };
    this.#workers.push(
      (await runWorker({
        env: { ...this.env, LOG_LEVEL: 'silent' },
        proc,
        withDatabase: true,
      })) as RunningWorker,
    );
  }

  /**
   * `limits` replaces limits of the contract. By default only the upgrade rate is lifted, because
   * the tests connect from one address far faster than real clients; pass {} for the contract's own.
   */
  async startApi(
    overrides: Record<string, string> = {},
    port = 0,
    limits: RealtimeModuleOptions['limits'] = { upgradeBurstPerAddress: 100_000 },
  ): Promise<Api> {
    const env = { ...this.env, ...overrides };
    const { capture, logger } = captureLogger();
    const auth = loadAuthConfig(env);
    const app = await createApiApp(
      loadConfig(env),
      logger,
      [
        DatabaseModule.register(),
        AuditModule.register(),
        AuthModule.register({ config: auth }),
        OperatorsModule.register(),
        OrganizationModule.register(),
        RealtimeModule.register({
          allowedOrigins: auth.sessions.allowedOrigins ?? [],
          ...(limits === undefined ? {} : { limits }),
        }),
      ],
      { principalSource: AccessTokenPrincipalSource },
    );
    await app.listen(port, '127.0.0.1');
    let closed = false;
    const api: Api = {
      app,
      port: addressOf(app).port,
      capture,
      tokens: app.get(AccessTokenService, { strict: false }),
      close: async () => {
        if (closed) return;
        closed = true;
        await app.close();
      },
    };
    this.#apis.push(api);
    return api;
  }

  async stop(): Promise<void> {
    await Client.closeAll();
    for (const worker of this.#workers) await worker.app.close();
    for (const api of this.#apis) await api.close();
    await this.sandbox.destroy();
  }

  q(text: string, values?: unknown[]) {
    return this.sandbox.as(this.sandbox.superUrl(), (c) => rowsOf(c, text, values));
  }

  async insert(text: string, values?: unknown[]): Promise<string> {
    return (await this.q(`${text} RETURNING id`, values))[0]?.id as string;
  }

  branch(): Promise<string> {
    const code = `A${++this.#counter}`;
    return this.insert('INSERT INTO branches (id, code, name) VALUES (uuidv7(), $1, $1)', [code]);
  }

  /** An operator holding `keys` (default: the owner set) in `branchId` (default: all branches). */
  async operator(keys?: string[], branchId: string | null = null, mustChange = false) {
    const username = `acc${++this.#counter}`;
    const operatorId = await this.insert(
      `INSERT INTO operators (id, username, display_name, password_hash, must_change_password)
       VALUES (uuidv7(), $1, $1, $2, $3)`,
      [username, this.#hash, mustChange],
    );
    let setId = this.#ownerSetId;
    if (keys !== undefined) {
      setId = await this.insert('INSERT INTO permission_sets (id, name) VALUES (uuidv7(), $1)', [
        username,
      ]);
      for (const key of keys) {
        await this.q(
          'INSERT INTO permission_set_items (permission_set_id, permission_key) VALUES ($1, $2)',
          [setId, key],
        );
      }
    }
    const assignmentId = await this.insert(
      'INSERT INTO operator_assignments (id, operator_id, permission_set_id, branch_id) VALUES (uuidv7(), $1, $2, $3)',
      [operatorId, setId, branchId],
    );
    return { operatorId, setId, assignmentId, username };
  }

  async session(api: Api, operatorId: string, app = 'manager_web', expiresIn = 7 * 86_400) {
    const sessionId = await this.insert(
      `INSERT INTO operator_sessions (id, operator_id, app, refresh_token_hash, created_at,
                                      last_used_at, expires_at, absolute_expires_at)
       VALUES (uuidv7(), $1, $2, $3, now() - interval '1 hour', now(),
               now() + make_interval(secs => $4), now() + interval '30 days')`,
      [operatorId, app, createHash('sha256').update(randomUUID()).digest('hex'), expiresIn],
    );
    const authVersion = (
      await this.q('SELECT auth_version FROM operators WHERE id = $1', [operatorId])
    )[0]?.auth_version as number;
    const token = this.sign(api, { sub: operatorId, sid: sessionId, av: authVersion });
    return { sessionId, authVersion, token };
  }

  sign(
    api: Api,
    claims: { sub: string; sid: string; av: number; scp?: 'password_change' },
    lifeSeconds = 900,
  ): string {
    // The service issues 900 s tokens: a shorter life is a token issued in the past.
    const { token } = api.tokens.sign(claims, new Date(Date.now() - (900 - lifeSeconds) * 1000));
    this.signedTokens.push(token);
    return token;
  }

  async signIn(
    api: Api,
    keys?: string[],
    branchId: string | null = null,
    app = 'manager_web',
  ): Promise<SignedIn> {
    const operator = await this.operator(keys, branchId);
    return { ...operator, ...(await this.session(api, operator.operatorId, app)) };
  }

  async connect(api: Api, token: string): Promise<Client> {
    const client = await Client.open(api.port);
    expect((await client.authenticate(token)).type).toBe('connection.authenticated');
    return client;
  }

  async subscribed(api: Api, token: string, ...branchIds: string[]): Promise<Client> {
    const client = await this.connect(api, token);
    const topics = branchIds.map((id) => `branch:${id}`);
    expect((await client.subscribe(topics)).data).toMatchObject({ topics, refused: [] });
    return client;
  }

  rest(
    api: Api,
    token: string,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    return fetch(`http://127.0.0.1:${api.port}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'idempotency-key': randomUUID(),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async versionOf(table: 'operators' | 'branches', id: string): Promise<number> {
    return (await this.q(`SELECT version FROM ${table} WHERE id = $1`, [id]))[0]?.version as number;
  }
}
