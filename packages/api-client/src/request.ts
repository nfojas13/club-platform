// Calls typed from the contract, with the session's token and the retry rules.
import type { ChangePasswordRequest, ParameterIdempotencyKey, paths } from '@club/contracts';
import { NetworkError, SignedOutError } from './errors.js';
import { apiError, type Reply, type Send } from './http.js';
import { sleep, type AbortSignalLike, type Clock } from './platform.js';
import type { Session } from './session.js';

/** These change the session, so they go through `client.session` and `client.changePassword`. */
type SessionPath =
  | '/auth/login'
  | '/auth/refresh'
  | '/auth/mobile/login'
  | '/auth/mobile/refresh'
  | '/auth/logout'
  | '/auth/change-password';

export type ApiPath = Exclude<keyof paths, SessionPath>;
export type ApiMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

export type MethodsOf<P extends ApiPath> = {
  [M in ApiMethod]: paths[P][M] extends { responses: object } ? M : never;
}[ApiMethod];

type Operation<P extends ApiPath, M extends ApiMethod> = paths[P][M];
type ParametersOf<O> = O extends { parameters: infer T } ? T : never;

type PathOption<O> = ParametersOf<O> extends { path: infer T } ? { path: T } : { path?: never };
type QueryOption<O> = ParametersOf<O> extends { query?: infer T } ? { query?: T } : object;
/** The headers of an operation whose headers are all optional, or never. */
type OptionalHeaders<O> = ParametersOf<O> extends { header?: infer H } ? NonNullable<H> : never;
type KeyOption<O> =
  ParametersOf<O> extends { header: { 'Idempotency-Key': ParameterIdempotencyKey } }
    ? /** Make it when the form opens and keep it until there is a final answer. */
      { idempotencyKey: string }
    : 'Idempotency-Key' extends keyof OptionalHeaders<O>
      ? [OptionalHeaders<O>] extends [never]
        ? { idempotencyKey?: never }
        : { idempotencyKey?: string }
      : { idempotencyKey?: never };
type BodyOption<O> = O extends { requestBody: { content: { 'application/json': infer T } } }
  ? { body: T }
  : { body?: never };

export type RequestOptions<P extends ApiPath, M extends ApiMethod> = PathOption<Operation<P, M>> &
  QueryOption<Operation<P, M>> &
  KeyOption<Operation<P, M>> &
  BodyOption<Operation<P, M>> & { signal?: AbortSignalLike };

type Json<R> = R extends { content: { 'application/json': infer T } } ? T : undefined;
export type ResponseOf<P extends ApiPath, M extends ApiMethod> =
  Operation<P, M> extends { responses: infer R } ? Json<R[keyof R & (200 | 201 | 204)]> : never;

export type Request = <P extends ApiPath, M extends MethodsOf<P>>(
  method: M,
  path: P,
  ...options: object extends RequestOptions<P, M>
    ? [options?: RequestOptions<P, M>]
    : [options: RequestOptions<P, M>]
) => Promise<ResponseOf<P, M>>;

/** No token is sent, and a signed-out app may call them. */
const PUBLIC_PATHS: ReadonlySet<string> = new Set([
  '/health/live',
  '/health/ready',
  '/metrics',
  '/status',
]);
/** Waits before the second and third attempt. */
const RETRY_DELAYS_MS = [250, 1000] as const;
/** A server that asks for longer is not waited for; the error says how long. */
const MAX_RETRY_AFTER_SECONDS = 30;

interface Call {
  method: string;
  url: string;
  body?: unknown;
  idempotencyKey?: string | undefined;
  signal?: AbortSignalLike | undefined;
  /** Repeat after a lost answer. */
  repeatable: boolean;
}

interface Options {
  path?: Record<string, string>;
  query?: Record<string, unknown>;
  body?: unknown;
  idempotencyKey?: string;
  signal?: AbortSignalLike;
}

function buildUrl(template: string, { path, query }: Options): string {
  const url = template.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = path?.[name];
    // These would name another route once the URL is normalized.
    if (typeof value !== 'string' || value === '' || value === '.' || value === '..') {
      throw new TypeError(`Path parameter ${name} is missing or not allowed`);
    }
    return encodeURIComponent(value);
  });
  const search = Object.entries(query ?? {})
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`)
    .join('&');
  return search === '' ? url : `${url}?${search}`;
}

export function createRequests(send: Send, session: Session, clock: Clock) {
  async function perform(call: Call): Promise<unknown> {
    const isPublic = PUBLIC_PATHS.has(call.url);
    const epoch = session.epoch;
    let refreshed = false;
    let attempt = 0;
    let token = isPublic ? undefined : await session.accessToken();
    for (;;) {
      // Never send one operator's request under the next one's sign-in.
      if (!isPublic && session.epoch !== epoch) throw new SignedOutError();
      const delay = call.repeatable ? RETRY_DELAYS_MS[attempt] : undefined;
      let reply: Reply;
      try {
        reply = await send(call.method, call.url, {
          headers: {
            ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
            ...(call.idempotencyKey === undefined
              ? {}
              : { 'Idempotency-Key': call.idempotencyKey }),
          },
          body: call.body,
          signal: call.signal,
        });
      } catch (error) {
        const lost = error instanceof NetworkError && error.reason !== 'aborted';
        if (!lost || delay === undefined) throw error;
        attempt += 1;
        await sleep(clock, delay, call.signal);
        continue;
      }
      if (reply.status < 300) {
        // What the previous operator asked to see must not reach the next one's screen. A command's
        // answer is still given: it was done, and saying otherwise could get it done twice.
        // So an app reads `session.epoch` before a command, and writes nothing from the answer to
        // its caches or screen if the epoch has changed since.
        if (call.method === 'get' && !isPublic && session.epoch !== epoch) {
          throw new SignedOutError();
        }
        return reply.body;
      }
      const error = apiError(reply);
      // A 401 is decided before anything is done, so every method is safe to send again.
      if (reply.status === 401 && token !== undefined && !refreshed) {
        refreshed = true;
        token = await session.refreshAfter(token);
        continue;
      }
      const busy =
        [502, 503, 504].includes(reply.status) || error.code === 'idempotency_request_in_progress';
      const wait = reply.retryAfterSeconds ?? 0;
      if (!busy || delay === undefined || wait > MAX_RETRY_AFTER_SECONDS) throw error;
      attempt += 1;
      await sleep(clock, Math.max(delay, wait * 1000), call.signal);
      if (call.signal?.aborted) throw new NetworkError('aborted');
      if (token !== undefined) token = await session.accessToken();
    }
  }

  // `async`, so that a bad path parameter rejects instead of throwing.
  const request = (async (method: string, path: string, options: Options = {}) =>
    perform({
      method,
      url: buildUrl(path, options),
      body: options.body,
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
      repeatable: method === 'get' || options.idempotencyKey !== undefined,
    })) as Request;

  /**
   * Not repeated by itself after a lost answer (a NetworkError: the change may have happened). The
   * caller may send the same body again with the same key, and the server replays its success.
   */
  async function changePassword(body: ChangePasswordRequest, idempotencyKey: string) {
    await perform({
      method: 'post',
      url: '/auth/change-password',
      body,
      idempotencyKey,
      repeatable: false,
    });
    await session.renew();
  }

  return { request, changePassword };
}
