import type { FieldProblem, Problem } from '@club/contracts';
import { HttpException, HttpStatus } from '@nestjs/common';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json; charset=utf-8';

/**
 * Codes of the contract's `KnownProblemCode`, and others the UI translates through its general
 * fallback (the contract allows open strings). Codes marked (*) are not yet listed in the contract.
 */
export const ProblemCodes = {
  validationFailed: 'validation_failed',
  unauthenticated: 'unauthenticated',
  forbidden: 'forbidden',
  notFound: 'not_found',
  rateLimited: 'rate_limited',
  internalError: 'internal_error',
  methodNotAllowed: 'method_not_allowed', // (*)
  payloadTooLarge: 'payload_too_large', // (*)
  unsupportedMediaType: 'unsupported_media_type', // (*)
  notReady: 'not_ready', // (*)
  badRequest: 'bad_request', // (*)
  idempotencyRequestInProgress: 'idempotency_request_in_progress', // (*)
  conflict: 'conflict', // (*) transaction conflict after every retry; the caller may try again
  passwordChangeRequired: 'password_change_required',
  temporaryPasswordExpired: 'temporary_password_expired',
} as const;

const TITLES: Readonly<Record<number, string>> = {
  400: 'Bad request',
  401: 'Authentication required',
  403: 'Forbidden',
  404: 'Not found',
  405: 'Method not allowed',
  409: 'Conflict',
  413: 'Payload too large',
  415: 'Unsupported media type',
  422: 'Unprocessable request',
  429: 'Too many requests',
  500: 'Internal server error',
  503: 'Service unavailable',
};

const DEFAULT_CODES: Readonly<Record<number, string>> = {
  400: ProblemCodes.badRequest,
  401: ProblemCodes.unauthenticated,
  403: ProblemCodes.forbidden,
  404: ProblemCodes.notFound,
  405: ProblemCodes.methodNotAllowed,
  413: ProblemCodes.payloadTooLarge,
  415: ProblemCodes.unsupportedMediaType,
  429: ProblemCodes.rateLimited,
  500: ProblemCodes.internalError,
  503: ProblemCodes.notReady,
};

export function problemFor(
  status: number,
  options: { code?: string; detail?: string; errors?: FieldProblem[] } = {},
): Problem {
  return {
    title: TITLES[status] ?? (status >= 500 ? 'Server error' : 'Request error'),
    status,
    code:
      options.code ??
      DEFAULT_CODES[status] ??
      (status >= 500 ? ProblemCodes.internalError : ProblemCodes.badRequest),
    ...(options.detail === undefined ? {} : { detail: options.detail }),
    ...(options.errors === undefined ? {} : { errors: options.errors }),
  };
}

/**
 * Thrown by services and controllers for an error the caller should see. `detail` is shown to
 * the client, so it must never hold internal information.
 */
export class ProblemException extends HttpException {
  constructor(
    status: number,
    readonly code: string,
    readonly detail?: string,
    readonly errors?: FieldProblem[],
  ) {
    super(code, status);
  }
}

export const notFound = (detail?: string): ProblemException =>
  new ProblemException(HttpStatus.NOT_FOUND, ProblemCodes.notFound, detail);
