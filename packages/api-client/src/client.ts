import { createSend } from './http.js';
import { globals, systemClock, type Clock, type FetchLike } from './platform.js';
import { createRequests } from './request.js';
import { requireSameOriginPath, requireSecureUrl } from './url.js';
import { Session, type AuthMode } from './session.js';

export interface ApiClientOptions {
  /**
   * Web: a path such as `/api/v1` (the page's own origin; the server has no CORS).
   * Mobile: a full https URL.
   */
  baseUrl: string;
  /** Development only: lets mobile use http to a host other than localhost. */
  allowInsecure?: boolean;
  auth: AuthMode;
  fetch?: FetchLike;
  clock?: Clock;
  /** Hermes has no `crypto.randomUUID`: pass the one of expo-crypto. */
  randomUUID?: () => string;
  timeoutMs?: number;
}

export function createApiClient(options: ApiClientOptions) {
  const clock = options.clock ?? systemClock;
  if (options.auth.platform === 'web') requireSameOriginPath(options.baseUrl);
  else requireSecureUrl(options.baseUrl, 'https', 'http', options.allowInsecure ?? false);
  const send = createSend({
    baseUrl: options.baseUrl.replace(/\/$/, ''),
    fetch: options.fetch ?? ((url, init) => globals.fetch(url, init)),
    clock,
    timeoutMs: options.timeoutMs ?? 15_000,
    credentials: options.auth.platform === 'web' ? 'same-origin' : 'omit',
  });
  const session = new Session(send, options.auth, clock);
  return {
    session,
    ...createRequests(send, session, clock),
    newIdempotencyKey(): string {
      const uuid = options.randomUUID?.() ?? globals.crypto?.randomUUID?.();
      if (uuid === undefined) throw new Error('No randomUUID: pass one to createApiClient');
      // The server takes lower case only, and iOS makes upper case.
      return uuid.toLowerCase();
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
