import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Secret } from '../../common/secret.js';

export const TOKEN_ISSUER = 'club-platform-server';
export const TOKEN_AUDIENCE = 'operator';
const TOKEN_TYPE = 'at+jwt';
const ALGORITHM = 'HS256';

export interface AccessTokenClaims {
  /** The operator. */
  readonly sub: string;
  /** The session family id. */
  readonly sid: string;
  /** The operator's auth_version when the token was made. */
  readonly av: number;
  /** `password_change` while the operator must change the password: only that call is allowed. */
  readonly scp?: 'password_change';
  readonly iat: number;
  readonly exp: number;
}

export interface SignedAccessToken {
  readonly token: string;
  readonly expiresAt: Date;
}

const b64 = (value: Buffer | string): string => Buffer.from(value).toString('base64url');

/**
 * Access tokens: compact JWTs signed with HMAC-SHA-256. Only this server makes and checks them, so
 * a shared key is enough; the algorithm is pinned in code and never read from the token. `kid`
 * names the key so that rotation can add a second one later. The token is a hint: the session and
 * `auth_version` are checked in the database on each request (ADR 0007, 0017).
 */
export class AccessTokenService {
  constructor(
    private readonly key: Secret,
    private readonly keyId: string,
    private readonly ttlSeconds: number,
  ) {}

  sign(claims: Omit<AccessTokenClaims, 'iat' | 'exp'>, now: Date): SignedAccessToken {
    const iat = Math.floor(now.getTime() / 1000);
    const exp = iat + this.ttlSeconds;
    const header = b64(JSON.stringify({ alg: ALGORITHM, typ: TOKEN_TYPE, kid: this.keyId }));
    const payload = b64(
      JSON.stringify({ iss: TOKEN_ISSUER, aud: TOKEN_AUDIENCE, ...claims, iat, exp }),
    );
    const signature = this.#signature(`${header}.${payload}`);
    return { token: `${header}.${payload}.${signature}`, expiresAt: new Date(exp * 1000) };
  }

  /** The claims of a valid, unexpired token, or undefined. Never throws. */
  verify(token: string, now: Date): AccessTokenClaims | undefined {
    const parts = token.split('.');
    if (parts.length !== 3 || token.length > 4096) return undefined;
    const [header, payload, signature] = parts as [string, string, string];
    const expected = Buffer.from(this.#signature(`${header}.${payload}`));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
    try {
      const head = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
      if (head.alg !== ALGORITHM || head.typ !== TOKEN_TYPE || head.kid !== this.keyId) {
        return undefined;
      }
      const body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
      if (body.iss !== TOKEN_ISSUER || body.aud !== TOKEN_AUDIENCE) return undefined;
      const { sub, sid, av, scp, iat, exp } = body;
      if (
        typeof sub !== 'string' ||
        typeof sid !== 'string' ||
        typeof av !== 'number' ||
        typeof iat !== 'number' ||
        typeof exp !== 'number' ||
        (scp !== undefined && scp !== 'password_change')
      ) {
        return undefined;
      }
      if (exp * 1000 <= now.getTime()) return undefined;
      return { sub, sid, av, iat, exp, ...(scp === undefined ? {} : { scp }) };
    } catch {
      return undefined;
    }
  }

  #signature(input: string): string {
    return createHmac('sha256', this.key.reveal()).update(input).digest('base64url');
  }
}
