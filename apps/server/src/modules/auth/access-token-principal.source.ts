import { Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import type { AuthenticatedPrincipal, PrincipalSource } from '../../auth/permissions/principal.js';
import { AccessTokenService } from './access-token.js';
import { AUTH_CLOCK, type AuthClock } from './auth.tokens.js';

/**
 * Names the caller from the access token and nothing else: the signature (HS256, pinned in code),
 * issuer, audience, type, key id and expiry are verified on every request, and the identity is
 * taken from the verified claims only, never from another header, a query parameter or an earlier
 * middleware's property. Whether the operator is still active, the session is live and
 * `auth_version` still matches is decided right after by the permission guard, in the database, on
 * every request (no cache), so a revoked session or an old `auth_version` is a 401 there.
 *
 * P1-15 replaces this class with its own (refresh and logout are its job); the production
 * allow-list in `principal.ts` then names that class.
 */
@Injectable()
export class AccessTokenPrincipalSource implements PrincipalSource {
  constructor(
    @Inject(AccessTokenService) private readonly tokens: AccessTokenService,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock,
  ) {}

  principalOf(request: Request): Promise<AuthenticatedPrincipal | undefined> {
    const header = request.headers.authorization;
    const match =
      typeof header === 'string' ? /^Bearer ([A-Za-z0-9._-]{1,4096})$/.exec(header) : null;
    const claims =
      match?.[1] === undefined ? undefined : this.tokens.verify(match[1], this.clock());
    return Promise.resolve(
      claims === undefined
        ? undefined
        : { operatorId: claims.sub, sessionId: claims.sid, authVersion: claims.av },
    );
  }
}
