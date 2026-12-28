import type { IncomingHttpHeaders } from 'node:http';
export const REFRESH_COOKIE_NAME = '__Secure-club_refresh';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';
export const CSRF_HEADER_VALUE = 'club-web';

/**
 * Set-Cookie value for the web refresh token (ADR 0017). `Secure` is always on (browsers treat
 * localhost as secure, so no configuration flag is needed); no `Domain`, so the cookie belongs to
 * the exact host; `SameSite=Strict`; a narrow path. No `Max-Age` and no `Expires`: a session
 * cookie, which the browser drops when it closes (ADR 0021); the server ends the session by its
 * own times.
 */
export function refreshCookie(token: string): string {
  return `${REFRESH_COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Strict; Path=${REFRESH_COOKIE_PATH}`;
}

/** Same name, Path and flags, an empty value and Max-Age=0, as the contract requires. */
export function clearedRefreshCookie(): string {
  return `${REFRESH_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=${REFRESH_COOKIE_PATH}; Max-Age=0`;
}

/**
 * The refresh cookie from a Cookie header. Two cookies with this name are ambiguous (a sibling
 * host can plant one), so that answers undefined, like a missing cookie.
 */
export function readRefreshCookie(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  let found: string | undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== REFRESH_COOKIE_NAME) continue;
    if (found !== undefined) return undefined;
    found = part.slice(eq + 1).trim();
  }
  return found === '' ? undefined : found;
}

/** Normalizes an allow-list entry to an origin (`https://host[:port]`); throws for anything else. */
export function normalizeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('allowed origin is not a URL');
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error('allowed origin must be a bare http(s) origin');
  }
  return url.origin;
}

export interface CsrfInput {
  readonly origin: string | undefined;
  readonly requestedWith: string | undefined;
}

/**
 * The cookie flows (refresh, cookie logout) need an `Origin` header that is exactly on the
 * allow-list, and `X-Requested-With: club-web`. Both are checked BEFORE the cookie is read, so a
 * refused request never consumes a token. A missing Origin is refused: browsers send it on every
 * cross-origin and same-origin POST that uses fetch, and clients that do not (mobile) use the body
 * route instead.
 */
export function csrfPasses(input: CsrfInput, allowedOrigins: readonly string[]): boolean {
  return (
    input.origin !== undefined &&
    allowedOrigins.includes(input.origin) &&
    input.requestedWith === CSRF_HEADER_VALUE
  );
}

/** `csrfPasses` for a request's headers. */
export function requestPassesCsrf(
  headers: IncomingHttpHeaders,
  allowedOrigins: readonly string[],
): boolean {
  const requestedWith = headers['x-requested-with'];
  return csrfPasses(
    {
      origin: headers.origin,
      requestedWith: typeof requestedWith === 'string' ? requestedWith : undefined,
    },
    allowedOrigins,
  );
}
