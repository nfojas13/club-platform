import { Catch, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { writeProblem } from '../../common/errors/problem.filter.js';
import { ProblemException, problemFor } from '../../common/errors/problem.js';
import { clearedRefreshCookie } from './refresh-cookie.js';

/**
 * The contract says every 401 of POST /auth/logout clears the refresh cookie. The permission guard
 * answers before the handler runs (no usable access token, session already ended), so the handler
 * cannot do it: this filter, bound to that one route, adds the clearing header to the guard's 401
 * and then writes the same problem the global filter would. Other statuses are written unchanged.
 */
@Catch(ProblemException)
export class ClearCookieOn401Filter implements ExceptionFilter<ProblemException> {
  catch(error: ProblemException, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const status = error.getStatus();
    if (res.headersSent) {
      res.end();
      return;
    }
    // Once, even when the handler already added it.
    if (status === 401 && !hasClearing(res.getHeader('Set-Cookie'))) {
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
