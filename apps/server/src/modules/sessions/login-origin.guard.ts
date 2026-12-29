import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { ProblemException } from '../../common/errors/problem.js';
import { SESSION_SETTINGS, type SessionSettings } from './sessions.tokens.js';

/**
 * Web sign-in: refuses an `Origin` that is present and not on the allow-list (ADR 0017). A guard, so
 * that it answers before the body is validated and before anything is counted or checked. A request
 * without an Origin passes: browsers send one on every POST, only scripts leave it out.
 */
@Injectable()
export class LoginOriginGuard implements CanActivate {
  constructor(@Inject(SESSION_SETTINGS) private readonly settings: SessionSettings) {}

  canActivate(context: ExecutionContext): boolean {
    const { origin } = context.switchToHttp().getRequest<Request>().headers;
    if (origin !== undefined && !this.settings.allowedOrigins.includes(origin)) {
      throw new ProblemException(403, 'csrf_check_failed');
    }
    return true;
  }
}
