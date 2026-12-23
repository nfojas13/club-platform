// Where tokens may be sent. Parsed by hand: Hermes has only part of `URL`.

// Controls, spaces and backslashes are rewritten by browsers; a query or fragment has no place here.
// eslint-disable-next-line no-control-regex -- refusing control characters is the point
const UNSAFE = /[\u0000-\u0020\u007f\\?#]/;
const AUTHORITY = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(:\d{1,5})?$/i;
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Throws unless `url` is `secure://host...`; `insecure` is for localhost or an explicit opt-in. */
export function requireSecureUrl(
  url: string,
  secure: 'https' | 'wss',
  insecure: 'http' | 'ws',
  allowInsecure: boolean,
): void {
  const match = UNSAFE.test(url) ? null : /^([a-z]+):\/\/([^/]*)(\/.*)?$/i.exec(url);
  const scheme = match?.[1]?.toLowerCase();
  // No "@" passes, so there is no user name or password.
  const host = AUTHORITY.exec(match?.[2] ?? '')?.[1]?.toLowerCase();
  const allowed =
    host !== undefined &&
    (scheme === secure || (scheme === insecure && (allowInsecure || LOCAL_HOSTS.has(host))));
  // The URL is not repeated: it may hold a password.
  if (!allowed) throw new Error(`The URL must be ${secure}://, without user, query or fragment`);
}

/** Web sends a cookie and needs the page's own origin, so only a path is taken. */
export function requireSameOriginPath(path: string): void {
  if (!path.startsWith('/') || path.startsWith('//') || UNSAFE.test(path)) {
    throw new Error('On web, baseUrl must be a path on the same origin, such as /api/v1');
  }
}
