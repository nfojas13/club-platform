import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { authRepository } from '../../db/auth-repository.js';
import { Database } from '../../db/index.js';
import { AccessTokenService } from './access-token.js';
import { AUTH_CLOCK, type AuthClock } from './auth.tokens.js';
import { unauthenticated } from './auth-errors.js';

/** Set on the request by `OperatorBearerGuard`. */
export interface OperatorAuth {
  readonly operatorId: string;
  readonly sessionId: string;
  /** True while the operator must change the password. */
  readonly passwordChangeOnly: boolean;
}

export type AuthenticatedRequest = Request & { operatorAuth?: OperatorAuth };

/**
 * TEMPORARY, until the permission guard of P1-16 and the session checks of P1-15: checks the access
 * token and, in the database, the session and `auth_version`, on every call (no cache, so a
 * disable or a password change is seen at once). It decides who the caller is; it grants nothing.
 * Only change-password uses it in P1-14.
 */
@Injectable()
export class OperatorBearerGuard implements CanActivate {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(AccessTokenService) private readonly tokens: AccessTokenService,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = req.headers.authorization;
    const match =
      typeof header === 'string' ? /^Bearer ([A-Za-z0-9._-]{1,4096})$/.exec(header) : null;
    const now = this.clock();
    const claims = match?.[1] === undefined ? undefined : this.tokens.verify(match[1], now);
    if (claims === undefined) throw unauthenticated();
    const live = await this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      async (tx) => {
        const session = await authRepository.findSession(tx, claims.sid);
        const operator = await authRepository.findOperatorById(tx, claims.sub);
        return { session, operator };
      },
    );
    if (
      live.session === undefined ||
      live.operator === undefined ||
      live.session.operatorId !== claims.sub ||
      live.session.revokedAt !== null ||
      live.session.expiresAt.getTime() <= now.getTime() ||
      live.operator.status !== 'active' ||
      live.operator.authVersion !== claims.av
    ) {
      throw unauthenticated();
    }
    req.operatorAuth = {
      operatorId: live.operator.id,
      sessionId: live.session.id,
      passwordChangeOnly: live.operator.mustChangePassword,
    };
    return true;
  }
}
