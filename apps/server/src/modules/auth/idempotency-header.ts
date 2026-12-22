import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';

const KEY = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * STOPGAP until `withIdempotency` of P1-12 is wired at merge: the contract requires the header on
 * POST /auth/change-password (400 `idempotency_key_missing` when absent, a lower-case UUID). Nothing is
 * stored here: the response is 204 without a body and the request holds passwords, which no store may keep.
 */
export function requireIdempotencyKey(header: unknown): string {
  if (header === undefined || header === '') {
    throw new ProblemException(
      400,
      'idempotency_key_missing',
      'The Idempotency-Key header is required.',
    );
  }
  if (typeof header !== 'string' || !KEY.test(header)) {
    throw new ProblemException(
      400,
      ProblemCodes.badRequest,
      'The Idempotency-Key header must be a lower-case UUID.',
    );
  }
  return header;
}
