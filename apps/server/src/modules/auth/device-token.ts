import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Secret } from '../../common/secret.js';
import { TOKEN_ISSUER } from './access-token.js';

const AUDIENCE = 'device';
const TOKEN_TYPE = 'dt+jwt';
const ALGORITHM = 'HS256';

/** What a device token is bound to (ADR 0027). */
export interface DeviceTokenClaims {
  readonly deviceId: string;
  readonly branchId: string;
  /** The `setup_keys` row it was asked with. */
  readonly setupKeyId: string;
  readonly bootId: string;
}

/**
 * Tokens of PCs: compact JWTs signed with HMAC-SHA-256. The key is derived from the access token
 * key, so no further secret is needed and a token of one audience never verifies as the other. The
 * server keeps no copy; what the token names is checked in the database on each request.
 */
export class DeviceTokenService {
  readonly #key: Buffer;

  constructor(
    accessTokenKey: Secret,
    private readonly keyId: string,
  ) {
    this.#key = createHmac('sha256', accessTokenKey.reveal())
      .update('club-device-token-key-v1')
      .digest();
  }

  sign(
    claims: DeviceTokenClaims,
    ttlSeconds: number,
    now: Date,
  ): { token: string; expiresAt: Date } {
    const iat = Math.floor(now.getTime() / 1000);
    const exp = iat + ttlSeconds;
    const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const input = `${b64({ alg: ALGORITHM, typ: TOKEN_TYPE, kid: this.keyId })}.${b64({
      iss: TOKEN_ISSUER,
      aud: AUDIENCE,
      sub: claims.deviceId,
      bid: claims.branchId,
      sk: claims.setupKeyId,
      boot: claims.bootId,
      iat,
      exp,
    })}`;
    return { token: `${input}.${this.#signature(input)}`, expiresAt: new Date(exp * 1000) };
  }

  /** The claims of a valid, unexpired token, or undefined. Never throws. */
  verify(token: string, now: Date): DeviceTokenClaims | undefined {
    return this.verifyWithExpiry(token, now)?.claims;
  }

  /** As `verify`, with when the token ends: a socket is trusted until then and no longer. */
  verifyWithExpiry(
    token: string,
    now: Date,
  ): { claims: DeviceTokenClaims; expiresAtMs: number } | undefined {
    const parts = token.split('.');
    if (parts.length !== 3 || token.length > 4096) return undefined;
    const [header, payload, signature] = parts as [string, string, string];
    const expected = Buffer.from(this.#signature(`${header}.${payload}`));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
    try {
      const decode = (part: string) =>
        JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
      const head = decode(header);
      if (head.alg !== ALGORITHM || head.typ !== TOKEN_TYPE || head.kid !== this.keyId) {
        return undefined;
      }
      const { iss, aud, sub, bid, sk, boot, exp } = decode(payload);
      if (
        iss !== TOKEN_ISSUER ||
        aud !== AUDIENCE ||
        typeof sub !== 'string' ||
        typeof bid !== 'string' ||
        typeof sk !== 'string' ||
        typeof boot !== 'string' ||
        typeof exp !== 'number' ||
        exp * 1000 <= now.getTime()
      ) {
        return undefined;
      }
      return {
        claims: { deviceId: sub, branchId: bid, setupKeyId: sk, bootId: boot },
        expiresAtMs: exp * 1000,
      };
    } catch {
      return undefined;
    }
  }

  #signature(input: string): string {
    return createHmac('sha256', this.#key).update(input).digest('base64url');
  }
}
