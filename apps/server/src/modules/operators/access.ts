import {
  type CanActivate,
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import type { PermissionKey } from '@club/contracts';
import type { Request, Response } from 'express';
import type { Observable } from 'rxjs';
import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';

/**
 * TEMPORARY SHIM. P1-15 (authentication) and P1-16 (PermissionGuard, `@RequirePermission`) are not
 * merged when this module is written. This file holds the three things the controllers need from
 * them, with their final names, so that the swap is a change of import:
 *  - `Principal`: the verified caller, set on the request by the authentication guard;
 *  - `RequirePermission(key)`: declares the permission of a route (P1-16 refuses to start when a
 *    route has none, and checks it before the handler runs);
 *  - `CurrentPrincipal`: reads the principal.
 * Until then `PrincipalGuard` answers 401 to a request that has no principal, so the routes fail
 * closed. Every mutating service call also re-checks the caller's permission against the database,
 * under the lock, in the transaction of the change.
 */
export interface Principal {
  readonly operatorId: string;
  /** The session (`sid`) of the access token. */
  readonly sessionId: string;
  readonly app: 'manager_web' | 'manager_mobile';
}

export const PERMISSION_METADATA = 'club:required-permission';
export const RequirePermission = (permission: PermissionKey) =>
  SetMetadata(PERMISSION_METADATA, permission);

export const PRINCIPAL_KEY = 'principal';
interface WithPrincipal {
  [PRINCIPAL_KEY]?: Principal;
}

export function principalOf(request: unknown): Principal {
  const principal = (request as WithPrincipal)[PRINCIPAL_KEY];
  if (principal === undefined) {
    throw new ProblemException(401, ProblemCodes.unauthenticated);
  }
  return principal;
}

@Injectable()
export class PrincipalGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    principalOf(context.switchToHttp().getRequest<Request>());
    return true;
  }
}

/** Every response of these routes carries `Cache-Control: no-store` and `Pragma: no-cache` (ADR 0017). */
@Injectable()
export class NoStoreInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const response = context.switchToHttp().getResponse<Response>();
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Pragma', 'no-cache');
    return next.handle();
  }
}
