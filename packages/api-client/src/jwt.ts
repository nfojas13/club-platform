const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * The `sid` claim of an access token (ADR 0017: the session id). NOT verified and never used to
 * permit anything: only to notice that the shared cookie now belongs to another sign-in.
 */
export function sessionIdOf(accessToken: string): string | undefined {
  let bits = 0;
  let buffered = 0;
  let json = '';
  for (const char of accessToken.split('.')[1] ?? '') {
    buffered = ((buffered << 6) | ALPHABET.indexOf(char)) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      json += String.fromCharCode((buffered >> bits) & 0xff);
    }
  }
  try {
    const { sid } = JSON.parse(json) as { sid?: unknown };
    return typeof sid === 'string' ? sid : undefined;
  } catch {
    return undefined;
  }
}
