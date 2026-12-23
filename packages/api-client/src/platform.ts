// What the app (or a test) supplies. Structural types: no DOM or React Native imports, and the
// browser, React Native and Node objects all fit them.

export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

export interface FetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  credentials: 'same-origin' | 'omit';
  /** A redirect could carry a token somewhere else. */
  redirect: 'error';
  /** Web only: React Native may turn it into a query parameter, which the server refuses. */
  cache?: 'no-store';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the platform's own AbortSignal
  signal?: any;
}

export interface FetchResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponse>;

export interface Clock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Mobile only: the Keychain or Keystore. On web the refresh token is a cookie that scripts cannot read. */
export interface RefreshTokenStore {
  read(): Promise<string | undefined>;
  write(refreshToken: string): Promise<void>;
  clear(): Promise<void>;
}

/** Runs `work` while no other tab of this browser runs its own. */
export type RefreshLock = <T>(work: () => Promise<T>) => Promise<T>;

/** Messages between the tabs of one browser. They hold access tokens: same origin only. */
export interface SessionChannel {
  post(message: unknown): void;
  listen(listener: (message: unknown) => void): void;
}

interface Globals {
  fetch: FetchLike;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  crypto?: { randomUUID?: () => string };
  AbortController?: new () => { readonly signal: unknown; abort(): void };
}

export const globals = globalThis as unknown as Globals;

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => globals.setTimeout(callback, ms),
  clearTimeout: (handle) => globals.clearTimeout(handle),
};

/** Ends early, without an error, when the signal aborts. */
export const sleep = (clock: Clock, ms: number, signal?: AbortSignalLike): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clock.clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = clock.setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });
