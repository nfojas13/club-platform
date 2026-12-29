import { Catch, Inject, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Request, Response } from 'express';
import { writeProblem } from '../../common/errors/problem.filter.js';
import { ProblemException, problemFor } from '../../common/errors/problem.js';
import { clearedRefreshCookie, requestPassesCsrf } from './refresh-cookie.js';
import { SESSION_SETTINGS, type SessionSettings } from './sessions.tokens.js';

/**
 * The contract says a 401 of POST /auth/logout clears the refresh cookie when the request passes the
 * Origin and `X-Requested-With` check, so that a form on another site cannot sign a browser out.
 * The permission guard answers before the handler runs (no usable access token, session already ended), so the handler
 * cannot do it: this filter, bound to that one route, adds the clearing header to the guard's 401
 * and then writes the same problem the global filter would. Other statuses are written unchanged.
 */
@Catch(ProblemException)
export class ClearCookieOn401Filter implements ExceptionFilter<ProblemException> {
  constructor(@Inject(SESSION_SETTINGS) private readonly settings: SessionSettings) {}

  catch(error: ProblemException, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const status = error.getStatus();
    if (res.headersSent) {
      res.end();
      return;
    }
    const { headers } = host.switchToHttp().getRequest<Request>();
    // Once, even when the handler already added it.
    if (
      status === 401 &&
      requestPassesCsrf(headers, this.settings.allowedOrigins) &&
      !hasClearing(res.getHeader('Set-Cookie'))
    ) {
      res.append('Set-Cookie', clearedRefreshCookie());
    }
    writeProblem(
      res,
      problemFor(status, {
        code: error.code,
        ...(error.detail === undefined ? {} : { detail: error.detail }),
        ...(error.errors === undefined ? {} : { errors: error.errors }),
      }),
    );
  }
}

function hasClearing(header: unknown): boolean {
  const cleared = clearedRefreshCookie();
  const values = Array.isArray(header) ? header : typeof header === 'string' ? [header] : [];
  return values.includes(cleared);
}
