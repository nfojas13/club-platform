// One request, one answer. No retries and no tokens of its own.
import type { Problem } from '@club/contracts';
import { ApiError, NetworkError } from './errors.js';
import { globals, type AbortSignalLike, type Clock, type FetchLike } from './platform.js';

export interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly retryAfterSeconds?: number;
}

export interface SendOptions {
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignalLike | undefined;
}

export type Send = (method: string, path: string, options?: SendOptions) => Promise<Reply>;

export interface TransportOptions {
  baseUrl: string;
  fetch: FetchLike;
  clock: Clock;
  timeoutMs: number;
  credentials: 'same-origin' | 'omit';
}

export function createSend(transport: TransportOptions): Send {
  const { baseUrl, fetch, clock, timeoutMs, credentials } = transport;
  return async (method, path, options = {}) => {
    const { signal } = options;
    if (signal?.aborted) throw new NetworkError('aborted');
    const controller = globals.AbortController ? new globals.AbortController() : undefined;
    let fail: (error: NetworkError) => void = () => {};
    // Raced as well as aborted, so a fetch that ignores the signal cannot hang a refresh for ever.
    const failed = new Promise<never>((_, reject) => {
      fail = (error) => {
        controller?.abort();
        reject(error);
      };
    });
    const timer = clock.setTimeout(() => fail(new NetworkError('timeout')), timeoutMs);
    const onAbort = () => fail(new NetworkError('aborted'));
    signal?.addEventListener('abort', onAbort);

    const exchange = async (): Promise<Reply> => {
      const response = await fetch(`${baseUrl}${path}`, {
        method: method.toUpperCase(),
        headers: {
          Accept: 'application/json',
          ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...options.headers,
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        credentials,
        redirect: 'error',
        ...(credentials === 'same-origin' ? { cache: 'no-store' as const } : {}),
        ...(controller ? { signal: controller.signal } : {}),
      });
      const text = await response.text();
      let body: unknown;
      try {
        body = text === '' ? undefined : JSON.parse(text);
      } catch {
        // A proxy's error page keeps its status; a "successful" one is a captive portal.
        if (response.status < 300) throw new NetworkError('bad_response');
      }
      const retryAfter = Number(response.headers.get('Retry-After') ?? '');
      return {
        status: response.status,
        body,
        ...(retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
      };
    };

    try {
      return await Promise.race([exchange(), failed]);
    } catch (error) {
      // The platform's own error is dropped on purpose: nothing of the request goes further.
      throw error instanceof NetworkError ? error : new NetworkError('offline');
    } finally {
      clock.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  };
}

export function apiError(reply: Reply): ApiError {
  const problem = reply.body as Partial<Problem> | undefined;
  return new ApiError(
    reply.status,
    typeof problem?.code === 'string' ? (problem as Problem) : undefined,
    reply.retryAfterSeconds,
  );
}
