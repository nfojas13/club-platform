/**
 * P1-23 acceptance tests (shared API client). Written from docs/PLAN.md P1-23, spec rule 11
 * (disconnects, clock changes, double submits), ADR 0017, the contract and the server's documented
 * behaviour (apps/server/README.md, the auth and session controllers). The fake server below is
 * modelled on that documentation, not on the client's code.
 */
import type { CurrentOperator } from '@club/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  NetworkError,
  SignedOutError,
  SignOutUnconfirmedError,
  StorageError,
  broadcastSessionChannel,
  createApiClient,
  createRealtime,
  webRefreshLock,
  type ApiClient,
  type Clock,
  type FetchInit,
  type FetchResponse,
  type RefreshTokenStore,
  type SessionEvent,
  type SocketLike,
} from './index.js';

// The package has no DOM or Node types: declare the little that the tests use.
declare const setImmediate: (callback: () => void) => void;
declare const console: Record<'log' | 'info' | 'warn' | 'error' | 'debug' | 'trace', () => void>;

const PASSWORD = 'correct horse battery staple';
const ACCESS_TTL = 900_000;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 25; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

class FakeClock implements Clock {
  time = Date.UTC(2026, 11, 23, 8, 0, 0);
  /** What the client's wall clock reads, relative to the server's. */
  skew = 0;
  private next = 0;
  private timers = new Map<number, { at: number; run: () => void }>();
  now = (): number => this.time + this.skew;
  setTimeout = (run: () => void, ms: number): unknown => {
    this.timers.set(++this.next, { at: this.time + Math.max(0, ms), run });
    return this.next;
  };
  clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };
  private due(limit: number): [number, { at: number; run: () => void }] | undefined {
    return [...this.timers].filter(([, t]) => t.at <= limit).sort((a, b) => a[1].at - b[1].at)[0];
  }
  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    await flush();
    for (let due = this.due(end); due; due = this.due(end)) {
      this.timers.delete(due[0]);
      this.time = Math.max(this.time, due[1].at);
      due[1].run();
      await flush();
    }
    this.time = end;
  }
  /** Runs timers until the promise settles, then returns or throws what it did. */
  async settle<T>(promise: Promise<T>, limit = 10 * 60_000): Promise<T> {
    let done = false;
    promise.then(
      () => (done = true),
      () => (done = true),
    );
    const end = this.time + limit;
    await flush();
    while (!done) {
      const due = this.due(end);
      if (!due) throw new Error('the call never settled');
      this.timers.delete(due[0]);
      this.time = Math.max(this.time, due[1].at);
      due[1].run();
      await flush();
    }
    return promise;
  }
}

interface Sent {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: string | undefined;
  credentials: string;
  at: number;
}
interface Reply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  cookie?: string | null;
}
type Fault = (
  sent: Sent,
) =>
  Promise<Reply | 'offline' | 'lose_response' | void> | Reply | 'offline' | 'lose_response' | void;

interface Family {
  sid: string;
  user: string;
  app: 'manager_web' | 'manager_mobile';
  token: string;
  retired: { token: string; at: number }[];
  lastRotation: number;
  revoked: boolean;
}

/** A browser's cookie jar: shared by every tab. Scripts cannot read it. */
interface Jar {
  refresh: string | undefined;
}

class FakeServer {
  readonly sent: Sent[] = [];
  readonly families: Family[] = [];
  readonly secrets = new Set<string>([PASSWORD]);
  readonly authVersions = new Map<string, number>();
  readonly stored = new Map<string, Reply>();
  faults: Fault[] = [];
  minRotationMs = 5_000;
  private n = 0;
  constructor(readonly clock: FakeClock) {}

  private refreshToken(): string {
    const token = `rt${String(++this.n).padStart(4, '0')}${'r'.repeat(37)}`;
    this.secrets.add(token);
    return token;
  }
  private accessToken(f: Family): string {
    const part = (o: object) =>
      btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    const iat = Math.floor(this.clock.time / 1000);
    const token = `${part({ alg: 'HS256', typ: 'at+jwt', kid: 'k1' })}.${part({
      iss: 'club-platform-server',
      aud: 'operator',
      sub: `id-${f.user}`,
      sid: f.sid,
      av: this.authVersions.get(f.user) ?? 1,
      iat,
      exp: iat + ACCESS_TTL / 1000,
      jti: ++this.n,
    })}.sig${this.n}`;
    this.secrets.add(token);
    return token;
  }
  claims(
    token: string | undefined,
  ): { sid: string; av: number; exp: number; sub: string } | undefined {
    const part = token?.split('.')[1];
    if (part === undefined) return undefined;
    return JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/'))) as never;
  }
  bearer(sent: Sent): string | undefined {
    return sent.headers['authorization'] ?? sent.headers['Authorization'];
  }
  header(sent: Sent, name: string): string | undefined {
    return Object.entries(sent.headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
  }
  /** The user whose token a request carried. */
  as(sent: Sent): string | undefined {
    const token = this.bearer(sent)?.slice('Bearer '.length);
    return this.claims(token)?.sub.slice(3);
  }
  calls(path: string, method?: string): Sent[] {
    return this.sent.filter((s) => s.path === path && (!method || s.method === method));
  }
  refreshes(): Sent[] {
    return this.sent.filter((s) => s.path.endsWith('/refresh'));
  }
  live(user: string): Family[] {
    return this.families.filter((f) => f.user === user && !f.revoked);
  }
  /** Every access token made so far is refused (as when permissions change). */
  expireAccessTokens(user: string): void {
    this.authVersions.set(user, (this.authVersions.get(user) ?? 1) + 1);
  }
  operator(user: string, sid: string): CurrentOperator {
    return {
      id: `id-${user}`,
      username: user,
      displayName: user,
      mustChangePassword: false,
      sessionId: sid,
      organization: {
        id: 'org',
        name: 'Pixel Arena',
        currency: 'PHP',
        timeZone: 'Asia/Manila',
        locale: 'en',
      },
      branches: [],
      permissions: [],
    } as unknown as CurrentOperator;
  }

  fetch(jar: Jar | undefined) {
    return async (url: string, init: FetchInit): Promise<FetchResponse> => {
      const path = url
        .replace(/^https:\/\/club\.example/, '')
        .replace(/^\/api\/v1/, '')
        .split('?')[0]!;
      const sent: Sent = {
        method: init.method.toUpperCase(),
        url,
        path,
        headers: { ...init.headers },
        body: init.body,
        credentials: init.credentials,
        at: this.clock.time,
      };
      this.sent.push(sent);
      const signal = init.signal as
        { aborted: boolean; addEventListener(t: string, l: () => void): void } | undefined;
      const answer = async (): Promise<FetchResponse> => {
        const cookie = init.credentials === 'omit' ? undefined : jar?.refresh;
        let reply: Reply | undefined;
        let lose = false;
        for (const fault of [...this.faults]) {
          const out = await fault(sent);
          if (out === 'offline') throw new TypeError(`fetch failed: ${JSON.stringify(sent)}`);
          if (out === 'lose_response') lose = true;
          else if (out) {
            reply = out;
            break;
          }
        }
        reply ??= this.handle(sent, cookie);
        if (lose) throw new TypeError(`connection reset: ${JSON.stringify(sent)}`);
        if (jar && reply.cookie !== undefined && init.credentials !== 'omit')
          jar.refresh = reply.cookie ?? undefined;
        const headers = Object.fromEntries(
          Object.entries(reply.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
        );
        const text = reply.body === undefined ? '' : JSON.stringify(reply.body);
        return {
          status: reply.status,
          headers: { get: (name) => headers[name.toLowerCase()] ?? null },
          text: () => Promise.resolve(text),
        };
      };
      if (!signal) return answer();
      return new Promise<FetchResponse>((resolve, reject) => {
        const abort = () => reject(new Error(`AbortError ${JSON.stringify(sent)}`));
        if (signal.aborted) return abort();
        signal.addEventListener('abort', abort);
        answer().then(resolve, reject);
      });
    };
  }

  private problem(status: number, code: string, extra: Partial<Reply> = {}): Reply {
    return { status, body: { type: 'about:blank', title: code, status, code }, ...extra };
  }

  private rotate(f: Family): void {
    f.retired.push({ token: f.token, at: this.clock.time });
    f.token = this.refreshToken();
    f.lastRotation = this.clock.time;
  }

  private handle(sent: Sent, cookie: string | undefined): Reply {
    const body = (sent.body ? JSON.parse(sent.body) : {}) as Record<string, string>;
    const route = `${sent.method} ${sent.path}`;
    const expiresAt = () => new Date(this.clock.time + ACCESS_TTL).toISOString();

    if (route === 'POST /auth/login' || route === 'POST /auth/mobile/login') {
      const mobile = sent.path.includes('mobile');
      if (body['password'] !== PASSWORD) return this.problem(401, 'invalid_credentials');
      const user = body['username']!;
      const f: Family = {
        sid: `sid-${++this.n}`,
        user,
        app: mobile ? 'manager_mobile' : 'manager_web',
        token: this.refreshToken(),
        retired: [],
        lastRotation: -Infinity,
        revoked: false,
      };
      this.families.push(f);
      const out = {
        accessToken: this.accessToken(f),
        accessTokenExpiresAt: expiresAt(),
        operator: this.operator(user, f.sid),
      };
      return mobile
        ? {
            status: 200,
            body: { ...out, refreshToken: f.token, refreshTokenExpiresAt: expiresAt() },
          }
        : { status: 200, body: out, cookie: f.token };
    }

    if (route === 'POST /auth/refresh' || route === 'POST /auth/mobile/refresh') {
      const mobile = sent.path.includes('mobile');
      if (!mobile && this.header(sent, 'x-requested-with') !== 'club-web')
        return this.problem(403, 'csrf_check_failed');
      const token = mobile ? body['refreshToken'] : cookie;
      const dead = () => this.problem(401, 'refresh_token_invalid', mobile ? {} : { cookie: null });
      const app = mobile ? 'manager_mobile' : 'manager_web';
      const f = this.families.find(
        (x) => x.app === app && (x.token === token || x.retired.some((r) => r.token === token)),
      );
      if (!f || f.revoked) return dead();
      if (f.token !== token) {
        const last = f.retired[f.retired.length - 1]!;
        if (last.token !== token || this.clock.time - last.at > (mobile ? 10_000 : 5_000)) {
          f.revoked = true;
          return dead();
        }
      } else if (this.clock.time - f.lastRotation < this.minRotationMs) {
        const wait = Math.ceil((f.lastRotation + this.minRotationMs - this.clock.time) / 1000);
        return this.problem(429, 'rate_limited', { headers: { 'Retry-After': String(wait) } });
      }
      this.rotate(f);
      const out = { accessToken: this.accessToken(f), accessTokenExpiresAt: expiresAt() };
      return mobile
        ? {
            status: 200,
            body: { ...out, refreshToken: f.token, refreshTokenExpiresAt: expiresAt() },
          }
        : { status: 200, body: out, cookie: f.token };
    }

    const claims = this.claims(this.bearer(sent)?.slice('Bearer '.length));
    const family = this.families.find((f) => f.sid === claims?.sid);
    const valid =
      claims &&
      family &&
      !family.revoked &&
      claims.exp * 1000 > this.clock.time &&
      claims.av === (this.authVersions.get(family.user) ?? 1);
    if (!valid) {
      return this.problem(
        401,
        'unauthenticated',
        route === 'POST /auth/logout' ? { cookie: null } : {},
      );
    }

    if (route === 'POST /auth/logout') {
      const owner = this.families.find(
        (f) => f.token === cookie || f.retired.some((r) => r.token === cookie),
      );
      if (cookie !== undefined && owner !== family) {
        return this.problem(401, 'unauthenticated', { cookie: null });
      }
      family.revoked = true;
      return { status: 204, cookie: null };
    }
    const key = this.header(sent, 'idempotency-key');
    if (route === 'POST /auth/change-password') {
      if (!key) return this.problem(400, 'idempotency_key_missing');
      this.expireAccessTokens(family.user);
      return { status: 204 };
    }
    if (route === 'POST /branches') {
      if (!key) return this.problem(400, 'idempotency_key_missing');
      const scope = `${family.user}:${key}`;
      let reply = this.stored.get(scope);
      if (!reply) {
        reply = {
          status: 201,
          body: { id: `b${++this.n}`, ...body, status: 'active', version: 1 },
        };
        this.stored.set(scope, reply);
      }
      return reply;
    }
    if (route === 'GET /auth/me')
      return { status: 200, body: this.operator(family.user, family.sid) };
    return { status: 200, body: { items: [], page: {} } };
  }
}

/** One lock and one broadcast bus, as the tabs of one browser have. */
class Browser {
  readonly jar: Jar = { refresh: undefined };
  private queue: Promise<unknown> = Promise.resolve();
  private channels: { onmessage: ((e: unknown) => void) | null }[] = [];
  /** Messages are held back until `deliver` when set. */
  holdMessages = false;
  private held: (() => void)[] = [];
  readonly posted: unknown[] = [];
  lock = webRefreshLock({
    request: <T>(_name: string, callback: () => Promise<T>): Promise<T> => {
      // A browser grants the lock a task later, after messages that were already posted.
      const run = this.queue.then(() => new Promise<void>((r) => setImmediate(r))).then(callback);
      this.queue = run.catch(() => undefined);
      return run;
    },
  });
  channel() {
    const port = {
      onmessage: null as ((e: unknown) => void) | null,
      postMessage: (message: unknown) => {
        this.posted.push(message);
        for (const other of this.channels) {
          if (other === port) continue;
          const data = JSON.parse(JSON.stringify(message)) as unknown;
          const send = () => other.onmessage?.({ data });
          if (this.holdMessages) this.held.push(send);
          else setImmediate(send);
        }
      },
    };
    this.channels.push(port);
    return broadcastSessionChannel(port);
  }
  deliver(): void {
    this.holdMessages = false;
    for (const send of this.held.splice(0)) send();
  }
}

class MemoryStore implements RefreshTokenStore {
  value: string | undefined;
  readonly log: string[] = [];
  writeGate: Promise<void> | undefined;
  failWrites = 0;
  failReads = 0;
  read = (): Promise<string | undefined> => {
    if (this.failReads-- > 0) return Promise.reject(new Error('keychain locked'));
    return Promise.resolve(this.value);
  };
  write = async (token: string): Promise<void> => {
    if (this.failWrites-- > 0) throw new Error(`keychain refused to save ${token}`);
    await this.writeGate;
    this.value = token;
    this.log.push(token);
  };
  clear = (): Promise<void> => {
    this.value = undefined;
    this.log.push('clear');
    return Promise.resolve();
  };
}

let clock: FakeClock;
let server: FakeServer;
let errors: unknown[];
let consoleLines: unknown[][];

beforeEach(() => {
  clock = new FakeClock();
  server = new FakeServer(clock);
  errors = [];
  consoleLines = [];
  for (const name of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) {
    vi.spyOn(console, name).mockImplementation(
      (...args: unknown[]) => void consoleLines.push(args),
    );
  }
});

/** After every test: no token or password in a URL, an error or the console. */
afterEach(() => {
  const describeError = (e: unknown): string => {
    if (typeof e !== 'object' || e === null) return JSON.stringify(e) ?? 'undefined';
    const own = Object.getOwnPropertyNames(e).map(
      (k) => `${k}=${describeError((e as Record<string, unknown>)[k])}`,
    );
    const text = e instanceof Error ? `${e.name}: ${e.message}` : JSON.stringify(e);
    return `${text} ${own.join(' ')}`;
  };
  const places = [
    ...server.sent.map((s) => s.url),
    ...errors.map(describeError),
    ...consoleLines.map((args) => args.map(describeError).join(' ')),
  ];
  vi.restoreAllMocks();
  for (const secret of server.secrets) {
    for (const place of places) expect(place.includes(secret), 'a secret leaked').toBe(false);
  }
});

/** Records the failure so that the leak check sees it. */
const failure = async (promise: Promise<unknown>): Promise<unknown> => {
  const error = await clock.settle(promise).then(
    () => {
      throw new Error('expected the call to fail');
    },
    (e: unknown) => e,
  );
  errors.push(error);
  return error;
};

interface Tab {
  client: ApiClient;
  events: SessionEvent[];
}
function watch(client: ApiClient): Tab {
  const events: SessionEvent[] = [];
  client.session.subscribe((e) => events.push(e));
  return { client, events };
}
function webTab(browser = new Browser(), withChannel = true): Tab & { browser: Browser } {
  const channel = withChannel ? { channel: browser.channel() } : {};
  return {
    browser,
    ...watch(
      createApiClient({
        baseUrl: '/api/v1',
        auth: { platform: 'web', lock: browser.lock, ...channel },
        fetch: server.fetch(browser.jar),
        clock,
      }),
    ),
  };
}
function mobile(store = new MemoryStore()): Tab & { store: MemoryStore } {
  return {
    store,
    ...watch(
      createApiClient({
        baseUrl: 'https://club.example/api/v1',
        auth: { platform: 'mobile', tokenStore: store },
        fetch: server.fetch(undefined),
        clock,
      }),
    ),
  };
}
const signIn = (tab: Tab, username = 'ana') =>
  clock.settle(tab.client.session.signIn({ username, password: PASSWORD }));
const me = (tab: Tab) => tab.client.request('get', '/auth/me');
const branch = (tab: Tab, key: string) =>
  tab.client.request('post', '/branches', {
    idempotencyKey: key,
    body: { code: 'MNL1', name: 'Main' },
  });
const signedOut = (tab: Tab) => tab.events.filter((e) => e.type === 'signed_out');
const deferred = () => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
};
/** Holds requests that match until `open` is called. */
function hold(match: (s: Sent) => boolean) {
  const gate = deferred();
  server.faults.push(async (s) => {
    if (match(s)) await gate.promise;
  });
  return gate;
}

const platforms = [
  ['web', () => webTab()],
  ['mobile', () => mobile()],
] as const;

describe('P1-23 uses generated types only; token storage is supplied by the app', () => {
  it('types calls from the contract', () => {
    const { client } = mobile();
    // Compile-time only (checked by `pnpm typecheck`).
    const never = async () => {
      // @ts-expect-error not a path of the contract
      await client.request('get', '/nothing');
      // @ts-expect-error session routes go through client.session
      await client.request('post', '/auth/refresh');
      // @ts-expect-error a command needs its idempotency key
      await client.request('post', '/branches', { body: { code: 'A1', name: 'A' } });
      await client.request('post', '/branches', {
        idempotencyKey: 'k',
        // @ts-expect-error there is no such field in the contract
        body: { code: 'A1', name: 'A', balance: 1 },
      });
    };
    expect(typeof never).toBe('function');
  });

  it('rule-11 keeps the mobile refresh token in the app store only and restores from it', async () => {
    const app = mobile();
    await signIn(app);
    expect(app.store.value).toBe(server.live('ana')[0]!.token);
    await clock.advance(60_000);
    const restarted = mobile(app.store);
    await expect(clock.settle(restarted.client.session.restore())).resolves.toBe('signed_in');
    expect(app.store.value).toBe(server.live('ana')[0]!.token);
  });

  it('never gives a web script a refresh token, and sends cookies only same-origin', async () => {
    const tab = webTab();
    await signIn(tab);
    server.expireAccessTokens('ana');
    await clock.settle(me(tab));
    const refresh = server.calls('/auth/refresh')[0]!;
    expect(refresh.body ?? '').not.toContain('rt0');
    expect(refresh.credentials).toBe('same-origin');
    expect(JSON.stringify(tab.browser.posted)).not.toContain(tab.browser.jar.refresh!);
  });

  it('mobile never sends cookies', async () => {
    const app = mobile();
    await signIn(app);
    await clock.settle(me(app));
    expect(server.sent.every((s) => s.credentials === 'omit')).toBe(true);
  });
});

describe('P1-23 several simultaneous 401 responses cause one refresh', () => {
  it.each(platforms)('%s: twenty calls, one refresh, all answered', async (_name, make) => {
    const tab = make();
    await signIn(tab);
    server.expireAccessTokens('ana');
    const results = await clock.settle(Promise.all(Array.from({ length: 20 }, () => me(tab))));
    expect(results).toHaveLength(20);
    expect(server.refreshes()).toHaveLength(1);
  });

  it.each(platforms)(
    '%s: a 401 that arrives after the refresh finished causes no second one',
    async (_name, make) => {
      const tab = make();
      await signIn(tab);
      server.expireAccessTokens('ana');
      let first = true;
      const late = deferred();
      server.faults.push(async (s) => {
        if (s.path === '/auth/me' && first) {
          first = false;
          const stale = {
            status: 401,
            body: { code: 'unauthenticated', status: 401, title: 'x', type: 'about:blank' },
          };
          await late.promise;
          return stale;
        }
      });
      const slow = me(tab);
      await flush();
      await clock.settle(me(tab));
      await clock.advance(20_000);
      late.open();
      await expect(clock.settle(slow)).resolves.toMatchObject({ username: 'ana' });
      expect(server.refreshes()).toHaveLength(1);
    },
  );

  it.each([true, false])(
    'two tabs (broadcast channel: %s) never present the same token twice',
    async (withChannel) => {
      const one = webTab(new Browser(), withChannel);
      const two = webTab(one.browser, withChannel);
      await signIn(one);
      await clock.settle(two.client.session.restore());
      await clock.advance(60_000);
      const before = server.refreshes().length;
      server.expireAccessTokens('ana');
      await clock.settle(Promise.all([me(one), me(two), me(one), me(two)]));
      expect(server.live('ana')).toHaveLength(1);
      expect(signedOut(one)).toEqual([]);
      expect(signedOut(two)).toEqual([]);
      if (withChannel) expect(server.refreshes().length - before).toBe(1);
    },
  );

  it('two tabs: a broadcast that arrives late does not end the session', async () => {
    const one = webTab();
    const two = webTab(one.browser);
    await signIn(one);
    await clock.settle(two.client.session.restore());
    await clock.advance(60_000);
    server.expireAccessTokens('ana');
    one.browser.holdMessages = true;
    await clock.settle(Promise.all([me(one), me(two)]));
    one.browser.deliver();
    await flush();
    await clock.advance(ACCESS_TTL);
    await clock.settle(Promise.all([me(one), me(two)]));
    expect(server.live('ana')).toHaveLength(1);
    expect([...signedOut(one), ...signedOut(two)]).toEqual([]);
  });
});

describe('P1-23 a refresh that cannot be answered never signs out', () => {
  const trouble: [string, Fault][] = [
    ['the network is down', (s) => (s.path.endsWith('/refresh') ? 'offline' : undefined)],
    ['the server answers 500', (s) => (s.path.endsWith('/refresh') ? { status: 500 } : undefined)],
    [
      'a proxy answers 502 with HTML',
      (s) => (s.path.endsWith('/refresh') ? { status: 502, body: '<html>' } : undefined),
    ],
    ['the server answers 503', (s) => (s.path.endsWith('/refresh') ? { status: 503 } : undefined)],
    [
      'the server answers 429',
      (s) =>
        s.path.endsWith('/refresh') ? { status: 429, headers: { 'Retry-After': '2' } } : undefined,
    ],
  ];
  describe.each(platforms)('%s', (_name, make) => {
    it.each(trouble)(
      '%s: the call fails, the session stays, and it recovers',
      async (_why, fault) => {
        const tab = make();
        await signIn(tab);
        server.expireAccessTokens('ana');
        server.faults.push(fault);
        const error = await failure(me(tab));
        expect(error).not.toBeInstanceOf(SignedOutError);
        expect(tab.client.session.status).toBe('signed_in');
        expect(signedOut(tab)).toEqual([]);
        server.faults = [];
        await clock.advance(60_000);
        await expect(clock.settle(me(tab))).resolves.toMatchObject({ username: 'ana' });
      },
    );
  });

  it('waits the Retry-After of a 429 before it refreshes again', async () => {
    const tab = webTab();
    await signIn(tab);
    server.expireAccessTokens('ana');
    let once = true;
    server.faults.push((s) => {
      if (s.path === '/auth/refresh' && once) {
        once = false;
        return { status: 429, headers: { 'Retry-After': '7' } };
      }
    });
    await clock.settle(me(tab));
    const [first, second] = server.refreshes();
    expect(second!.at - first!.at).toBeGreaterThanOrEqual(7_000);
  });

  it.each(platforms)(
    '%s: rule-11 one lost refresh response does not end the session',
    async (_name, make) => {
      const tab = make();
      await signIn(tab);
      server.expireAccessTokens('ana');
      let once = true;
      server.faults.push((s) => {
        if (s.path.endsWith('/refresh') && once) {
          once = false;
          return 'lose_response';
        }
      });
      await clock.settle(me(tab).catch((e: unknown) => errors.push(e)));
      // The app's next call, a moment later (inside the server's grace window).
      await clock.advance(1_000);
      server.faults = [];
      await clock.settle(me(tab));
      expect(server.live('ana')).toHaveLength(1);
      expect(tab.client.session.status).toBe('signed_in');
    },
  );

  it.each(platforms)(
    '%s: restore with no network throws and is not signed out',
    async (_name, make) => {
      const tab = make();
      await signIn(tab);
      const reloaded = 'browser' in tab ? webTab(tab.browser) : mobile(tab.store);
      server.faults.push(() => 'offline');
      const error = await failure(reloaded.client.session.restore());
      expect(error).toBeInstanceOf(NetworkError);
      expect(reloaded.client.session.status).not.toBe('signed_out');
      expect(signedOut(reloaded)).toEqual([]);
      server.faults = [];
      await clock.advance(30_000);
      await expect(clock.settle(reloaded.client.session.restore())).resolves.toBe('signed_in');
    },
  );

  it('rule-11 a reload right after a refresh (server answers 429) stays signed in', async () => {
    const tab = webTab();
    await signIn(tab);
    server.expireAccessTokens('ana');
    await clock.settle(me(tab));
    const reloaded = webTab(tab.browser);
    await expect(clock.settle(reloaded.client.session.restore())).resolves.toBe('signed_in');
  });

  it('a locked keychain at start is a StorageError, not a sign-out', async () => {
    const app = mobile();
    await signIn(app);
    const restarted = mobile(app.store);
    app.store.failReads = 1;
    const error = await failure(restarted.client.session.restore());
    expect(error).toBeInstanceOf(StorageError);
    expect(restarted.client.session.status).not.toBe('signed_out');
    await expect(clock.settle(restarted.client.session.restore())).resolves.toBe('signed_in');
  });
});

describe('P1-23 a refused refresh signs out once', () => {
  it.each(platforms)(
    '%s: ten waiting calls, one signed_out event, no more requests',
    async (_name, make) => {
      const tab = make();
      await signIn(tab);
      server.families[0]!.revoked = true;
      const results = await clock.settle(
        Promise.allSettled(Array.from({ length: 10 }, () => me(tab))),
      );
      for (const r of results) {
        expect(r.status).toBe('rejected');
        if (r.status === 'rejected') errors.push(r.reason);
      }
      expect(
        results.every((r) => r.status === 'rejected' && r.reason instanceof SignedOutError),
      ).toBe(true);
      expect(server.refreshes()).toHaveLength(1);
      expect(signedOut(tab)).toEqual([{ type: 'signed_out', reason: 'refused' }]);
      expect(tab.client.session.status).toBe('signed_out');
      const count = server.sent.length;
      expect(await failure(me(tab))).toBeInstanceOf(SignedOutError);
      expect(server.sent).toHaveLength(count);
      if ('store' in tab) expect(tab.store.value).toBeUndefined();
    },
  );

  it('a fresh visit with no cookie restores as signed out', async () => {
    await expect(clock.settle(webTab().client.session.restore())).resolves.toBe('signed_out');
    await expect(clock.settle(mobile().client.session.restore())).resolves.toBe('signed_out');
  });
});

describe('P1-23 the rotated mobile token is saved before it is used', () => {
  it('sends nothing with the new access token until the new refresh token is stored', async () => {
    const app = mobile();
    await signIn(app);
    server.expireAccessTokens('ana');
    const gate = deferred();
    app.store.writeGate = gate.promise;
    const call = me(app);
    await clock.advance(100);
    expect(server.calls('/auth/me')).toHaveLength(1);
    gate.open();
    await clock.settle(call);
    expect(app.store.value).toBe(server.live('ana')[0]!.token);
  });

  it('a failed save is a StorageError and a later call, past the grace window, still works', async () => {
    const app = mobile();
    await signIn(app);
    server.expireAccessTokens('ana');
    app.store.failWrites = 1;
    const error = await failure(me(app));
    expect(error).toBeInstanceOf(StorageError);
    expect(app.client.session.status).toBe('signed_in');
    await clock.advance(ACCESS_TTL + 60_000);
    await expect(clock.settle(me(app))).resolves.toMatchObject({ username: 'ana' });
    expect(server.live('ana')).toHaveLength(1);
    expect(app.store.value).toBe(server.live('ana')[0]!.token);
  });
});

describe('P1-23 / rule-11 retries of a command reuse the same idempotency key', () => {
  const keys = () =>
    server.calls('/branches', 'POST').map((s) => server.header(s, 'idempotency-key'));

  it('after lost responses the same key and body go again and one branch is made', async () => {
    const tab = webTab();
    await signIn(tab);
    let lost = 0;
    server.faults.push((s) => (s.path === '/branches' && lost++ < 1 ? 'lose_response' : undefined));
    const key = tab.client.newIdempotencyKey();
    await clock.settle(branch(tab, key));
    expect(keys().length).toBeGreaterThan(1);
    expect(new Set(keys())).toEqual(new Set([key]));
    expect(new Set(server.calls('/branches').map((s) => s.body)).size).toBe(1);
    expect(server.stored.size).toBe(1);
  });

  it('keeps the key through a 401, a refresh and a network failure', async () => {
    const app = mobile();
    await signIn(app);
    server.expireAccessTokens('ana');
    let n = 0;
    server.faults.push((s) => (s.path === '/branches' && ++n === 2 ? 'offline' : undefined));
    await clock.settle(branch(app, 'key-1'));
    expect(keys().length).toBeGreaterThanOrEqual(3);
    expect(new Set(keys())).toEqual(new Set(['key-1']));
    expect(server.stored.size).toBe(1);
  });

  it('gives up with the outcome unknown after a bounded number of attempts', async () => {
    const tab = webTab();
    await signIn(tab);
    server.faults.push(() => 'offline');
    expect(await failure(branch(tab, 'key-2'))).toBeInstanceOf(NetworkError);
    expect(keys().length).toBeLessThanOrEqual(10);
    expect(new Set(keys())).toEqual(new Set(['key-2']));
  });

  it('a request that hangs ends as a timeout', async () => {
    const tab = webTab();
    await signIn(tab);
    server.faults.push(() => new Promise<never>(() => undefined));
    const error = (await failure(branch(tab, 'key-3'))) as NetworkError;
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.reason).toBe('timeout');
    expect(new Set(keys())).toEqual(new Set(['key-3']));
  });

  it('does not repeat a call that the app aborted', async () => {
    const tab = webTab();
    await signIn(tab);
    server.faults.push(() => new Promise<never>(() => undefined));
    const listeners: (() => void)[] = [];
    const signal = {
      aborted: false,
      addEventListener: (_t: 'abort', l: () => void) => void listeners.push(l),
      removeEventListener: () => undefined,
    };
    const call = tab.client.request('post', '/branches', {
      idempotencyKey: 'key-4',
      body: { code: 'MNL1', name: 'Main' },
      signal,
    });
    await flush();
    signal.aborted = true;
    for (const l of listeners) l();
    expect(((await failure(call)) as NetworkError).reason).toBe('aborted');
    await clock.advance(120_000);
    expect(keys()).toHaveLength(1);
  });

  it('makes a new key for each new intent', () => {
    const { client } = mobile();
    const made = Array.from({ length: 100 }, () => client.newIdempotencyKey());
    expect(new Set(made).size).toBe(100);
  });

  it('change-password never changes its key, and afterwards the operator stays signed in', async () => {
    const tab = webTab();
    await signIn(tab);
    let lost = 0;
    server.faults.push((s) =>
      s.path === '/auth/change-password' && lost++ === 0 ? 'offline' : undefined,
    );
    const change = () =>
      tab.client.changePassword(
        { currentPassword: PASSWORD, newPassword: 'another long passphrase' },
        'key-cp',
      );
    // The client may retry by itself or leave it to the app; either way the key is the same.
    await clock.settle(change()).catch(() => clock.settle(change()));
    const sent = server
      .calls('/auth/change-password')
      .map((s) => server.header(s, 'idempotency-key'));
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(new Set(sent)).toEqual(new Set(['key-cp']));
    await clock.advance(10_000);
    await expect(clock.settle(me(tab))).resolves.toMatchObject({ username: 'ana' });
    expect(tab.client.session.status).toBe('signed_in');
  });
});

describe('P1-23 / rule-11 calls that are not safe to repeat are sent once', () => {
  const unsafe: [string, (tab: Tab) => Promise<unknown>][] = [
    [
      'PATCH',
      (t) => t.client.request('patch', '/organization', { body: { version: 1, name: 'x' } }),
    ],
    [
      'DELETE',
      (t) => t.client.request('delete', '/auth/sessions/{sessionId}', { path: { sessionId: 's' } }),
    ],
    [
      'PUT',
      (t) =>
        t.client.request('put', '/operators/{operatorId}/assignments', {
          path: { operatorId: 'o' },
          body: { version: 1, assignments: [] },
        }),
    ],
  ];
  const faults: [string, Reply | 'offline' | 'lose_response'][] = [
    ['lost response', 'lose_response'],
    ['offline', 'offline'],
    ['500', { status: 500 }],
    ['503', { status: 503 }],
    ['429', { status: 429, headers: { 'Retry-After': '1' } }],
  ];
  describe.each(unsafe)('%s', (method, call) => {
    it.each(faults)('%s: one attempt', async (_why, fault) => {
      const tab = webTab();
      await signIn(tab);
      server.faults.push(() => fault);
      await failure(call(tab));
      await clock.advance(120_000);
      expect(server.sent.filter((s) => s.method === method)).toHaveLength(1);
    });
  });

  it.each(faults)(
    'sign-in is never repeated (%s): a failure counts towards the lockout',
    async (_why, fault) => {
      const tab = webTab();
      server.faults.push(() => fault);
      await failure(tab.client.session.signIn({ username: 'ana', password: PASSWORD }));
      await clock.advance(120_000);
      expect(server.sent).toHaveLength(1);
    },
  );

  it('a wrong password is an ApiError with the code, sent once', async () => {
    const tab = webTab();
    const error = (await failure(
      tab.client.session.signIn({ username: 'ana', password: 'wrong' }),
    )) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('invalid_credentials');
    expect(server.sent).toHaveLength(1);
  });
});

describe('P1-23 sign-out refreshes first and never takes that 401 as signed out', () => {
  describe.each(platforms)('%s', (_name, make) => {
    it('with an expired access token the server session really ends', async () => {
      const tab = make();
      await signIn(tab);
      await clock.advance(ACCESS_TTL + 60_000);
      await clock.settle(tab.client.session.signOut());
      expect(server.live('ana')).toHaveLength(0);
      expect(signedOut(tab)).toEqual([{ type: 'signed_out', reason: 'sign_out' }]);
      expect(server.calls('/auth/logout')).toHaveLength(1);
      const order = server.sent.map((s) => s.path);
      expect(order.findIndex((p) => p.endsWith('/refresh'))).toBeLessThan(
        order.indexOf('/auth/logout'),
      );
      if ('store' in tab) expect(tab.store.value).toBeUndefined();
    });

    it('with a client clock an hour behind the server session still ends', async () => {
      clock.skew = -3_600_000;
      const tab = make();
      await signIn(tab);
      await clock.advance(ACCESS_TTL + 60_000);
      await clock.settle(tab.client.session.signOut());
      expect(server.live('ana')).toHaveLength(0);
    });

    it('right after a refresh (the server answers 429 to another) the session still ends', async () => {
      const tab = make();
      await signIn(tab);
      server.expireAccessTokens('ana');
      await clock.settle(me(tab));
      await clock.settle(tab.client.session.signOut());
      expect(server.live('ana')).toHaveLength(0);
    });

    it('when the refresh cannot be answered it throws and the operator stays signed in', async () => {
      const tab = make();
      await signIn(tab);
      await clock.advance(ACCESS_TTL + 60_000);
      server.faults.push(() => 'offline');
      await failure(tab.client.session.signOut());
      expect(tab.client.session.status).toBe('signed_in');
      expect(signedOut(tab)).toEqual([]);
      expect(server.calls('/auth/logout')).toHaveLength(0);
    });

    it('a 401 from logout is never reported as a successful sign-out', async () => {
      const tab = make();
      await signIn(tab);
      await clock.advance(10_000);
      // As the real server answers: every 401 of logout clears the web cookie.
      server.faults.push((s) =>
        s.path === '/auth/logout'
          ? { status: 401, body: { code: 'unauthenticated' }, cookie: null }
          : undefined,
      );
      const error = await failure(tab.client.session.signOut());
      expect(server.live('ana')).toHaveLength(1);
      if ('browser' in tab) {
        // The cookie is gone, so nothing can end the server session any more: the app says so.
        expect(error).toBeInstanceOf(SignOutUnconfirmedError);
        expect(tab.client.session.status).toBe('signed_out');
        expect(signedOut(tab)).toHaveLength(1);
        expect(tab.browser.jar.refresh).toBeUndefined();
        expect(await failure(me(tab))).toBeInstanceOf(SignedOutError);
      } else {
        // Mobile still holds its refresh token: it stays signed in and can try again.
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).status).toBe(401);
        expect(tab.client.session.status).toBe('signed_in');
        expect(signedOut(tab)).toEqual([]);
        expect(tab.store.value).toBe(server.live('ana')[0]!.token);
        server.faults = [];
        await clock.advance(10_000);
        await clock.settle(tab.client.session.signOut());
        expect(server.live('ana')).toHaveLength(0);
      }
    });

    it('two taps on sign-out end one session and report it once', async () => {
      const tab = make();
      await signIn(tab);
      await clock.settle(
        Promise.allSettled([tab.client.session.signOut(), tab.client.session.signOut()]),
      );
      expect(server.live('ana')).toHaveLength(0);
      expect(signedOut(tab)).toHaveLength(1);
      expect(tab.client.session.status).toBe('signed_out');
    });

    it.each(['refresh first', 'sign-out first'])(
      'racing a refresh (%s) never brings the session back',
      async (order) => {
        const tab = make();
        await signIn(tab);
        server.expireAccessTokens('ana');
        const gate = hold((s) => s.path.endsWith('/refresh'));
        let call: Promise<unknown>;
        let out: Promise<void>;
        if (order === 'refresh first') {
          call = me(tab);
          await flush();
          out = tab.client.session.signOut();
        } else {
          out = tab.client.session.signOut();
          await flush();
          call = me(tab);
        }
        const settledCall = call.catch((e: unknown) => errors.push(e));
        await flush();
        gate.open();
        await clock.settle(out);
        await clock.settle(settledCall);
        await clock.advance(60_000);
        expect(server.live('ana')).toHaveLength(0);
        expect(tab.client.session.status).toBe('signed_out');
        expect(await failure(me(tab))).toBeInstanceOf(SignedOutError);
        if ('store' in tab) expect(tab.store.value).toBeUndefined();
      },
    );
  });

  it.each(['not yet delivered', 'no channel'])(
    'sign-out in a tab after another operator signed in (broadcast %s) leaves them signed in',
    async (broadcast) => {
      const one = webTab(new Browser(), broadcast !== 'no channel');
      const two = webTab(one.browser, broadcast !== 'no channel');
      await signIn(one);
      await clock.settle(two.client.session.restore());
      await clock.advance(60_000);
      one.browser.holdMessages = broadcast === 'not yet delivered';
      await signIn(two, 'ben');
      await flush();
      const cookie = one.browser.jar.refresh;
      expect(await failure(one.client.session.signOut())).toBeInstanceOf(SignedOutError);
      one.browser.deliver();
      await flush();
      expect(server.live('ben')).toHaveLength(1);
      expect(server.calls('/auth/logout')).toHaveLength(0);
      expect(one.browser.jar.refresh).toBeDefined();
      expect(cookie).toBeDefined();
      await clock.advance(10_000);
      await expect(clock.settle(me(two))).resolves.toMatchObject({ username: 'ben' });
    },
  );

  it('signing out in one tab signs the other out', async () => {
    const one = webTab();
    const two = webTab(one.browser);
    await signIn(one);
    await clock.settle(two.client.session.restore());
    await clock.settle(one.client.session.signOut());
    await flush();
    expect(two.client.session.status).toBe('signed_out');
    expect(await failure(me(two))).toBeInstanceOf(SignedOutError);
  });
});

describe('P1-23 queued calls are never sent as the next operator', () => {
  /** Every request with this key carried ana's token. */
  const onlyAsAna = () => {
    for (const s of server.calls('/branches')) expect(server.as(s)).toBe('ana');
  };
  const swaps: [string, (tab: Tab) => Promise<void>][] = [
    [
      'sign-out then sign-in',
      async (tab) => {
        await clock.settle(tab.client.session.signOut());
        await signIn(tab, 'ben');
      },
    ],
    ['sign-in on top', async (tab) => void (await signIn(tab, 'ben'))],
  ];
  describe.each(platforms)('%s', (_name, make) => {
    it.each(swaps)('%s: a command waiting to be retried is dropped', async (_why, swap) => {
      const tab = make();
      await signIn(tab);
      let once = true;
      server.faults.push((s) => {
        if (s.path === '/branches' && once) {
          once = false;
          return 'offline';
        }
      });
      const queued = branch(tab, 'key-ana');
      const result = queued.then(
        () => 'sent',
        (e: unknown) => (errors.push(e), e),
      );
      await flush();
      // Sign the next operator in without letting the retry timer run first.
      if (_why === 'sign-in on top')
        await tab.client.session.signIn({ username: 'ben', password: PASSWORD });
      else await swap(tab);
      await clock.advance(120_000);
      onlyAsAna();
      expect(await result).toBeInstanceOf(SignedOutError);
    });

    it.each(swaps)('%s: a command whose 401 arrives late is not sent again', async (_why, swap) => {
      const tab = make();
      await signIn(tab);
      const gate = deferred();
      server.faults.push(async (s) => {
        if (s.path === '/branches') {
          await gate.promise;
          return { status: 401, body: { code: 'unauthenticated' } };
        }
      });
      const result = branch(tab, 'key-ana').catch((e: unknown) => (errors.push(e), e));
      await flush();
      await clock.advance(6_000);
      await swap(tab);
      gate.open();
      await expect(clock.settle(result)).resolves.toBeInstanceOf(SignedOutError);
      onlyAsAna();
      expect(server.calls('/branches')).toHaveLength(1);
    });

    it('a call waiting for a refresh is not sent as the operator who signs in meanwhile', async () => {
      const tab = make();
      await signIn(tab);
      server.expireAccessTokens('ana');
      const gate = hold((s) => s.path.endsWith('/refresh'));
      const result = branch(tab, 'key-ana').catch((e: unknown) => (errors.push(e), e));
      await flush();
      const next = tab.client.session.signIn({ username: 'ben', password: PASSWORD });
      await flush();
      gate.open();
      await clock.settle(next);
      await clock.settle(result);
      await clock.advance(120_000);
      onlyAsAna();
      await expect(clock.settle(me(tab))).resolves.toMatchObject({ username: 'ben' });
    });
  });

  it.each(['delivered', 'not yet delivered', 'no channel'])(
    'another tab signs in as someone else (broadcast %s): this tab never sends its call as them',
    async (broadcast) => {
      const one = webTab(new Browser(), broadcast !== 'no channel');
      const two = webTab(one.browser, broadcast !== 'no channel');
      await signIn(one);
      await clock.settle(two.client.session.restore());
      await clock.advance(60_000);
      one.browser.holdMessages = broadcast === 'not yet delivered';
      await signIn(two, 'ben');
      await flush();
      server.expireAccessTokens('ana');
      const knew = one.events.some((e) => e.type === 'replaced');
      expect(knew).toBe(broadcast === 'delivered');
      await clock.settle(branch(one, 'key-ana').catch((e: unknown) => errors.push(e)));
      // A tab that has not heard yet still believes it is ana: nothing may go as ben.
      if (!knew) onlyAsAna();
      one.browser.deliver();
      await flush();
      await clock.settle(branch(one, 'key-old-form').catch((e: unknown) => errors.push(e)));
      // Once the tab has said it was replaced, later calls may be the new operator's.
      const asBen = server.calls('/branches').filter((s) => server.as(s) === 'ben');
      if (asBen.length > 0) expect(one.events.map((e) => e.type)).toContain('replaced');
    },
  );
});

describe('P1-23 / rule-11 wrong client clocks', () => {
  it.each([3_600_000, -3_600_000])(
    'a clock off by %i ms neither loops on refresh nor signs out',
    async (skew) => {
      clock.skew = skew;
      const tab = webTab();
      await signIn(tab);
      for (let i = 0; i < 10; i++) {
        await clock.settle(me(tab));
        await clock.advance(1_000);
      }
      expect(server.refreshes().length).toBeLessThanOrEqual(1);
      await clock.advance(ACCESS_TTL);
      await clock.settle(me(tab));
      expect(tab.client.session.status).toBe('signed_in');
    },
  );
});

describe('P1-23 errors and logs hold no tokens', () => {
  it.each(platforms)('%s: every kind of failure is free of tokens', async (_name, make) => {
    const tab = make();
    await signIn(tab);
    const faults: Fault[] = [
      () => 'offline',
      () => 'lose_response',
      () => ({ status: 500, body: { code: 'internal_error' } }),
      () => ({ status: 200, body: undefined }),
      () => new Promise<never>(() => undefined),
    ];
    for (const fault of faults) {
      server.faults = [fault];
      await clock.settle(me(tab)).catch((e: unknown) => errors.push(e));
      await clock.settle(tab.client.session.signOut()).catch((e: unknown) => errors.push(e));
      if (tab.client.session.status !== 'signed_in') {
        server.faults = [];
        await clock.advance(10_000);
        await signIn(tab);
      }
    }
    // The leak check runs after the test.
    expect(errors.length).toBeGreaterThan(0);
  });
});

class FakeSocket implements SocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly messages: string[] = [];
  closed = false;
  constructor(
    readonly url: string,
    readonly at: number,
  ) {}
  send(data: string): void {
    this.messages.push(data);
  }
  close(): void {
    this.closed = true;
    this.onclose?.({ code: 1000 });
  }
  open(): void {
    this.onopen?.({});
  }
  drop(): void {
    this.closed = true;
    this.onerror?.({});
    this.onclose?.({ code: 1006 });
  }
  receive(value: unknown): void {
    this.onmessage?.({ data: typeof value === 'string' ? value : JSON.stringify(value) });
  }
}

describe('P1-23 the WebSocket reconnects with backoff and tells the app to refetch', () => {
  const URL = 'wss://club.example/ws/v1/manager';
  async function setup(random = () => 0.999) {
    const tab = webTab();
    await signIn(tab);
    const sockets: FakeSocket[] = [];
    const events: unknown[] = [];
    let resyncs = 0;
    const realtime = createRealtime({
      session: tab.client.session,
      url: URL,
      openingMessages: (token) => [JSON.stringify({ token })],
      createSocket: (url) => {
        const s = new FakeSocket(url, clock.time);
        sockets.push(s);
        return s;
      },
      onEvent: (e) => events.push(e),
      onResync: () => void resyncs++,
      clock,
      random,
    });
    realtime.start();
    await flush();
    const last = () => sockets[sockets.length - 1]!;
    /** Waits for the next connection attempt and returns how long it took. */
    const nextSocket = async () => {
      const from = clock.time;
      const count = sockets.length;
      while (sockets.length === count) {
        if (clock.time - from > 300_000) throw new Error('no reconnect within 5 minutes');
        await clock.advance(100);
      }
      return clock.time - from;
    };
    return { tab, realtime, sockets, events, last, nextSocket, resyncs: () => resyncs };
  }
  const tokenOf = (s: FakeSocket) => (JSON.parse(s.messages[0]!) as { token: string }).token;

  it('sends the token in the first message, never in the URL, and resyncs on every connection', async () => {
    const t = await setup();
    t.last().open();
    await flush();
    expect(t.last().url).toBe(URL);
    expect(server.secrets.has(tokenOf(t.last()))).toBe(true);
    expect(t.resyncs()).toBe(1);
    t.last().drop();
    await t.nextSocket();
    t.last().open();
    await flush();
    expect(t.resyncs()).toBe(2);
    expect(t.last().url).toBe(URL);
    t.realtime.stop();
  });

  it('waits longer between failures, up to a bound', async () => {
    const t = await setup();
    const waits: number[] = [];
    for (let i = 0; i < 12; i++) {
      t.last().drop();
      waits.push(await t.nextSocket());
    }
    expect(waits[3]!).toBeGreaterThan(waits[0]!);
    expect(Math.max(...waits)).toBeLessThanOrEqual(120_000);
    expect(waits[11]!).toBeGreaterThanOrEqual(waits[4]!);
    t.realtime.stop();
  });

  it('a server that accepts and at once closes does not cause a tight loop', async () => {
    const t = await setup();
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      t.last().open();
      await flush();
      t.last().drop();
      waits.push(await t.nextSocket());
    }
    expect(waits[5]!).toBeGreaterThan(waits[0]!);
    t.realtime.stop();
  });

  it('after a long outage connects with a fresh token', async () => {
    const t = await setup();
    t.last().open();
    await flush();
    const first = tokenOf(t.last());
    await clock.advance(ACCESS_TTL + 60_000);
    t.last().drop();
    await t.nextSocket();
    t.last().open();
    await flush();
    expect(tokenOf(t.last())).not.toBe(first);
    expect(server.claims(tokenOf(t.last()))!.exp * 1000).toBeGreaterThan(clock.time);
    t.realtime.stop();
  });

  it('keeps trying while the refresh cannot be answered, without signing out', async () => {
    const t = await setup();
    t.last().open();
    await clock.advance(ACCESS_TTL + 60_000);
    server.faults.push(() => 'offline');
    t.last().drop();
    await clock.advance(120_000);
    expect(t.tab.client.session.status).toBe('signed_in');
    server.faults = [];
    const count = t.sockets.length;
    await clock.advance(120_000);
    expect(t.sockets.length).toBeGreaterThan(count);
    t.realtime.stop();
  });

  it('delivers known events and ignores unknown or broken messages', async () => {
    const t = await setup();
    t.last().open();
    const event = {
      id: '0190a000-0000-7000-8000-000000000001',
      type: 'session.updated',
      v: 1,
      occurredAt: '2026-12-23T08:00:00Z',
      data: { sessionId: 'a', stationId: 'b', startedAt: '2026-12-23T08:00:00Z', version: 1 },
    };
    t.last().receive('not json');
    t.last().receive('null');
    t.last().receive({ ...event, type: 'future.thing' });
    t.last().receive({ ...event, v: 2 });
    t.last().receive(event);
    await flush();
    expect(t.events).toEqual([event]);
    t.realtime.stop();
  });

  it('does not reconnect after stop', async () => {
    const t = await setup();
    t.last().open();
    t.realtime.stop();
    await clock.advance(600_000);
    expect(t.sockets).toHaveLength(1);
    expect(t.last().closed).toBe(true);
  });

  it('closes and stays closed after sign-out', async () => {
    const t = await setup();
    t.last().open();
    await clock.settle(t.tab.client.session.signOut());
    await clock.advance(600_000);
    expect(t.sockets).toHaveLength(1);
    expect(t.last().closed).toBe(true);
  });

  it('closes when another tab signs in as another operator', async () => {
    const t = await setup();
    t.last().open();
    const other = webTab(t.tab.browser);
    await signIn(other, 'ben');
    await clock.advance(600_000);
    expect(t.sockets).toHaveLength(1);
    expect(t.last().closed).toBe(true);
  });

  it('closes when a sign-in in the same tab replaces the operator, without a sign-out', async () => {
    const t = await setup();
    t.last().open();
    await signIn(t.tab, 'ben');
    await clock.advance(1_000);
    // The connection authenticated as ana must not go on feeding ben's screen.
    expect(t.sockets[0]!.closed).toBe(true);
  });

  it('signs out when the server says this session was revoked, not for another session', async () => {
    const t = await setup();
    t.last().open();
    const revoked = (sessionId: string) => ({
      id: '0190a000-0000-7000-8000-000000000002',
      type: 'operator_session.revoked',
      v: 1,
      occurredAt: '2026-12-23T08:00:00Z',
      data: { sessionId, reason: 'signed_out' },
    });
    t.last().receive(revoked('somebody-else'));
    await flush();
    expect(t.tab.client.session.status).toBe('signed_in');
    server.families[0]!.revoked = true;
    t.last().receive(revoked(server.families[0]!.sid));
    await clock.advance(600_000);
    expect(t.tab.client.session.status).toBe('signed_out');
    expect(t.sockets).toHaveLength(1);
  });
});
