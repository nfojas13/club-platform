import { Catch, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { writeProblem } from '../../common/errors/problem.filter.js';
import { problemFor } from '../../common/errors/problem.js';
import { RateLimitedError } from './auth-errors.js';

/** 429 always carries Retry-After (contract). */
@Catch(RateLimitedError)
export class RateLimitedFilter implements ExceptionFilter<RateLimitedError> {
  catch(error: RateLimitedError, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    res.setHeader('Retry-After', String(error.retryAfterSeconds));
    setNoStore(res);
    writeProblem(res, problemFor(429, { code: error.code }));
  }
}

export function setNoStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
}
