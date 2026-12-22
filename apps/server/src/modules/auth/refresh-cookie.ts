/** The cookie of the web refresh token (ADR 0017). P1-15 owns reading and clearing it. */
export const REFRESH_COOKIE_NAME = '__Secure-club_refresh';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

/**
 * `Secure` is always on and no `Domain` is set; browsers treat localhost as secure. The token is
 * base64url, so it needs no escaping.
 */
export function refreshCookie(token: string, maxAgeSeconds: number): string {
  return `${REFRESH_COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Strict; Path=${REFRESH_COOKIE_PATH}; Max-Age=${maxAgeSeconds}`;
}
