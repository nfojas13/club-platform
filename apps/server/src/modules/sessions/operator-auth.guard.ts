import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';
import { SessionService, type AuthenticatedOperator } from './session.service.js';
import { ACCESS_TOKEN_VERIFIER, type AccessTokenVerifier } from './sessions.tokens.js';

const ALLOW_WHILE_PASSWORD_CHANGE = Symbol('ALLOW_WHILE_PASSWORD_CHANGE');
const OPERATOR = Symbol('AUTHENTICATED_OPERATOR');

/** `x-allowed-while-password-change` of the contract: GET /auth/me, change-password and logout only. */
export const AllowWhilePasswordChange = () => SetMetadata(ALLOW_WHILE_PASSWORD_CHANGE, true);

const BEARER = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i;
const MAX_TOKEN_LENGTH = 4096;

/** The bearer token of a request, or undefined when the header is missing or malformed. */
export function bearerToken(request: Request): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = BEARER.exec(header);
  const token = match?.[1];
  return token !== undefined && token.length <= MAX_TOKEN_LENGTH ? token : undefined;
}

type WithOperator = Request & { [OPERATOR]?: AuthenticatedOperator };

export function operatorOf(request: Request): AuthenticatedOperator {
  const operator = (request as WithOperator)[OPERATOR];
  if (operator === undefined) throw new Error('no authenticated operator on this request');
  return operator;
}

/** The signed-in operator of the request. Only on a route that has `OperatorAuthGuard`. */
export const CurrentOperator = createParamDecorator((_: unknown, context: ExecutionContext) =>
  operatorOf(context.switchToHttp().getRequest<Request>()),
);

/**
 * Authenticates an access token on every request: signature and claims (verifier), then the
 * database check of the session and `auth_version` (so logout, remote sign-out, password change
 * and disabling take effect on the next request), then the forced password change rule.
 * Permissions are P1-16's guard, which runs after this one.
 */
@Injectable()
export class OperatorAuthGuard implements CanActivate {
  constructor(
    @Inject(ACCESS_TOKEN_VERIFIER) private readonly verifier: AccessTokenVerifier,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<WithOperator>();
    const token = bearerToken(request);
    const claims = token === undefined ? undefined : await this.verifier.verify(token);
    const operator = claims === undefined ? undefined : await this.sessions.authenticate(claims);
    if (operator === undefined) {
      throw new ProblemException(401, ProblemCodes.unauthenticated);
    }
    const allowed = this.reflector.getAllAndOverride<boolean | undefined>(
      ALLOW_WHILE_PASSWORD_CHANGE,
      [context.getHandler(), context.getClass()],
    );
    if (operator.mustChangePassword && allowed !== true) {
      throw new ProblemException(403, 'password_change_required');
    }
    request[OPERATOR] = operator;
    return true;
  }
}
