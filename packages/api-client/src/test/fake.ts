// A fake server with the behaviour of the real auth routes that the client depends on: rotation,
// one grace use, the cookie cleared by every 401 of logout, and replay by idempotency key.
import type { FetchInit, FetchResponse, RefreshLock, SessionChannel } from '../platform.js';
import type { SocketLike } from '../realtime.js';

export const token = (sid: string, n: number): string =>
  `h.${btoa(JSON.stringify({ sid, n })).replace(/=+$/, '')}.s`;

export interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
  init: FetchInit;
}

type Fault = 'offline' | 'lost' | 'hang' | { status: number; code?: string; retryAfter?: number };

interface Family {
  sid: string;
  current: string;
  previous: string | undefined;
  revoked: boolean;
}

const refreshValue = (n: number) => `refresh-${n}-`.padEnd(43, 'x');

export class FakeServer {
  readonly seen: Seen[] = [];
  /** The browser's cookie jar. */
  cookie: string | undefined;
  readonly families: Family[] = [];
  readonly replies = new Map<string, unknown>();
  writes = 0;
  grace = true;
  /** Called as each request arrives, before it is handled. */
  onSeen: ((path: string) => void) | undefined;
  readonly #valid = new Map<string, Family>();
  #faults: { path: string; fault: Fault }[] = [];
  #counter = 0;

  /** The next request to `path` fails. `lost` is handled by the server, but the answer never arrives. */
  fail(path: string, fault: Fault, times = 1): void {
    for (let i = 0; i < times; i += 1) this.#faults.push({ path, fault });
  }

  expireAccessTokens(): void {
    this.#valid.clear();
  }

  revokeAll(): void {
    for (const family of this.families) family.revoked = true;
    this.#valid.clear();
  }

  #held = new Map<string, Promise<void>>();

  /** Requests to `path` are handled at once, but answered only after the returned release. */
  hold(path: string): () => void {
    let release = () => {};
    this.#held.set(path, new Promise((resolve) => (release = resolve)));
    return release;
  }

  calls(path: string): Seen[] {
    return this.seen.filter((call) => call.path === path);
  }

  readonly fetch = async (url: string, init: FetchInit): Promise<FetchResponse> => {
    const path = url.replace(/^.*\/api\/v1/, '');
    const call: Seen = {
      method: init.method,
      path,
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      init,
    };
    this.seen.push(call);
    this.onSeen?.(path);
    await Promise.resolve();
    const index = this.#faults.findIndex((f) => f.path === path);
    const fault = index < 0 ? undefined : this.#faults.splice(index, 1)[0]?.fault;
    if (fault === 'offline') throw new TypeError('fetch failed');
    if (fault === 'hang') return new Promise(() => {});
    if (typeof fault === 'object') {
      if (path === '/auth/logout' && fault.status === 401) this.cookie = undefined;
      return respond(fault.status, fault.code && { code: fault.code }, fault.retryAfter);
    }
    const response = this.#handle(call);
    if (fault === 'lost') throw new TypeError('connection reset');
    await this.#held.get(path);
    return response;
  };

  #handle({ path, headers, body }: Seen): FetchResponse {
    const mobile = path.startsWith('/auth/mobile/');
    if (path.endsWith('/login')) {
      const sid = `session-${this.families.length + 1}`;
      const current = refreshValue(++this.#counter);
      const family = { sid, current, previous: undefined, revoked: false };
      this.families.push(family);
      return this.#tokens(family, mobile, { operator: { id: 'op-1' } });
    }
    if (path.endsWith('/refresh')) {
      const presented = mobile ? (body as { refreshToken: string }).refreshToken : this.cookie;
      const family = this.families.find((f) => f.current === presented || f.previous === presented);
      const refused = () => {
        if (!mobile) this.cookie = undefined;
        return respond(401, { code: 'refresh_token_invalid' });
      };
      if (family === undefined || family.revoked) return refused();
      const isCurrent = family.current === presented;
      if (!isCurrent && !this.grace) {
        family.revoked = true;
        return refused();
      }
      // A graced token is accepted once: nothing is left to accept after it.
      family.previous = isCurrent ? family.current : undefined;
      family.current = refreshValue(++this.#counter);
      return this.#tokens(family, mobile, {});
    }
    const bearer = headers.Authorization?.replace('Bearer ', '') ?? '';
    const session = this.#valid.get(bearer);
    const ok = session !== undefined && !session.revoked;
    if (path === '/auth/logout') {
      this.cookie = undefined;
      if (!ok) return respond(401, { code: 'unauthenticated' });
      session.revoked = true;
      return respond(204);
    }
    if (path.startsWith('/health/') || path === '/status') return respond(200, { status: 'ok' });
    if (!ok) return respond(401, { code: 'unauthenticated' });
    const key = headers['Idempotency-Key'];
    if (key !== undefined) {
      if (!this.replies.has(key)) {
        this.writes += 1;
        this.replies.set(key, { id: `record-${this.writes}` });
      }
      return path === '/auth/change-password' ? respond(204) : respond(201, this.replies.get(key));
    }
    return respond(200, { id: 'op-1', path });
  }

  #tokens(family: Family, mobile: boolean, extra: object): FetchResponse {
    const accessToken = token(family.sid, ++this.#counter);
    this.#valid.set(accessToken, family);
    if (!mobile) this.cookie = family.current;
    return respond(200, {
      accessToken,
      accessTokenExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      ...(mobile ? { refreshToken: family.current } : {}),
      ...extra,
    });
  }
}

function respond(status: number, body?: unknown, retryAfter?: number): FetchResponse {
  return {
    status,
    headers: {
      get: (name) =>
        name === 'Retry-After' && retryAfter !== undefined ? String(retryAfter) : null,
    },
    text: () => Promise.resolve(body ? JSON.stringify(body) : ''),
  };
}

export class MemoryStore {
  value: string | undefined;
  failWrites = 0;
  readonly log: string[] = [];

  read = () => Promise.resolve(this.value);
  write = (value: string) => {
    if (this.failWrites > 0) {
      this.failWrites -= 1;
      return Promise.reject(new Error(`cannot write ${value}`));
    }
    this.log.push('write');
    this.value = value;
    return Promise.resolve();
  };
  clear = () => {
    this.log.push('clear');
    this.value = undefined;
    return Promise.resolve();
  };
}

/** One browser: a lock and a broadcast channel that its tabs share. */
export function browser() {
  let tail: Promise<unknown> = Promise.resolve();
  const lock: RefreshLock = (work) => {
    const run = tail.then(work);
    tail = run.catch(() => undefined);
    return run;
  };
  const tabs: ((message: unknown) => void)[] = [];
  const channel = (): SessionChannel => {
    const mine = tabs.length;
    tabs.push(() => {});
    return {
      post: (message) =>
        tabs.forEach((listener, i) => {
          if (i !== mine) queueMicrotask(() => tabs[i]?.(message));
        }),
      listen: (listener) => {
        tabs[mine] = listener;
      },
    };
  };
  return { lock, channel };
}

export class FakeSocket implements SocketLike {
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  readonly sent: string[] = [];
  closed = false;

  /** After `accept`, renewals and heartbeats are answered unless the server goes silent. */
  accepted = false;
  silent = false;
  expiresInSeconds = 900;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
    const { type } = this.message(-1);
    // Later, as a network would: never from inside `send`.
    queueMicrotask(() => {
      if (!this.accepted || this.silent || this.closed) return;
      if (type === 'authenticate') this.authenticated();
      if (type === 'heartbeat') {
        this.receive(envelope('connection.heartbeat', { expiresInSeconds: this.expiresInSeconds }));
      }
    });
  }
  close(): void {
    this.closed = true;
  }
  receive(message: unknown): void {
    this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) });
  }

  /** What the client sent, parsed; -1 is the latest. */
  message(index: number): { type?: string; [key: string]: unknown } {
    try {
      return (JSON.parse(this.sent.at(index) ?? 'null') as { type?: string } | null) ?? {};
    } catch {
      return {};
    }
  }
  authenticated(): void {
    this.receive(
      envelope('connection.authenticated', {
        sessionId: 'session-1',
        expiresInSeconds: this.expiresInSeconds,
        heartbeatIntervalSeconds: 25,
      }),
    );
  }
  /** Answers the latest subscribe, or the one with `requestId`. */
  subscribed(refused: string[] = [], requestId = this.message(-1).requestId): void {
    const asked = (this.message(-1).topics ?? []) as string[];
    this.receive(
      envelope('subscription.updated', {
        requestId,
        topics: asked.filter((topic) => !refused.includes(topic)),
        refused: refused.map((topic) => ({ topic, code: 'topic_unavailable' })),
      }),
    );
  }
  /** The server's side of a whole handshake. */
  accept(): void {
    this.onopen?.({});
    this.authenticated();
    this.subscribed();
    this.accepted = true;
  }
}

export const envelope = (type: string, data: object) => ({
  id: '0',
  type,
  v: 1,
  occurredAt: '2026-12-24T00:00:00Z',
  data,
});
