import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';

/** 429 with a `Retry-After` header, which `RateLimitedFilter` adds. */
export class RateLimitedError extends ProblemException {
  constructor(readonly retryAfterSeconds: number) {
    super(429, ProblemCodes.rateLimited);
  }
}

/** The one answer for an unknown name, a wrong password, a disabled account and an expired temporary password. */
export const invalidCredentials = (): ProblemException =>
  new ProblemException(401, 'invalid_credentials');

export const forbidden = (code: string = ProblemCodes.forbidden): ProblemException =>
  new ProblemException(403, code);

export const unauthenticated = (): ProblemException =>
  new ProblemException(401, ProblemCodes.unauthenticated);
