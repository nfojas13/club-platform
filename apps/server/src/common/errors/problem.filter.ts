import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Inject,
} from '@nestjs/common';
import type { Problem } from '@club/contracts';
import type { Request, Response } from 'express';
import type { Logger } from 'pino';
import { AuditRecordError } from '../../modules/audit/index.js';
import { TransactionConflictError } from '../../db/errors.js';
import { LOGGER } from '../tokens.js';
import { PROBLEM_CONTENT_TYPE, ProblemException, ProblemCodes, problemFor } from './problem.js';

/** What the body parser and other Express middleware attach to their errors. */
interface HttpLikeError {
  readonly status?: unknown;
  readonly type?: unknown;
}

function statusOfMiddlewareError(error: unknown): { status: number; type: string } | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { status, type } = error as HttpLikeError;
  if (typeof status === 'number' && status >= 400 && status < 500 && typeof type === 'string') {
    return { status, type };
  }
  return undefined;
}

export function writeProblem(res: Response, problem: Problem): void {
  res.status(problem.status).setHeader('Content-Type', PROBLEM_CONTENT_TYPE);
  // The contract lists both on every error answer, and ADR 0017 on every response.
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.send(JSON.stringify(problem));
}

/**
 * Turns every exception into an RFC 9457 problem. A message that did not come from our own code
 * is never copied into the response: the client gets a fixed title and code only. The full error
 * goes to the log, with credentials masked.
 */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  constructor(@Inject(LOGGER) private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<Request>();

    const problem = this.toProblem(exception);
    // The same key is still being processed: tell the client when to try again.
    if (
      exception instanceof ProblemException &&
      exception.code === ProblemCodes.idempotencyRequestInProgress &&
      !res.headersSent
    ) {
      res.setHeader('Retry-After', '1');
    }
    // An error raised on purpose (for example not_ready while draining) is not an unhandled error.
    if (problem.status >= 500 && !(exception instanceof ProblemException)) {
      this.logger.error({ err: exception, method: req.method, path: req.path }, 'unhandled error');
    }
    if (res.headersSent) {
      res.end();
      return;
    }
    // A transaction that lost every deadlock or serialization retry: nothing was saved, try again.
    if (exception instanceof TransactionConflictError) res.setHeader('Retry-After', '1');
    writeProblem(res, problem);
  }

  private toProblem(exception: unknown) {
    if (exception instanceof ProblemException) {
      return problemFor(exception.getStatus(), {
        code: exception.code,
        ...(exception.detail === undefined ? {} : { detail: exception.detail }),
        ...(exception.errors === undefined ? {} : { errors: exception.errors }),
      });
    }
    // The one audit refusal that the person at the keyboard caused: a secret typed into a reason.
    // Fixed text and code, so the UI can show its own translated hint; the reason itself is never echoed.
    if (exception instanceof AuditRecordError && exception.code === 'reason_not_allowed') {
      return problemFor(422, {
        code: 'reason_not_allowed',
        detail: 'The reason must not contain passwords, codes or keys.',
        errors: [{ pointer: '/reason', code: 'invalid_value' }],
      });
    }
    if (exception instanceof TransactionConflictError) {
      return problemFor(409, { code: ProblemCodes.conflict });
    }
    // Nest wraps the errors of the body parser in an HttpException and keeps the original as cause.
    const fromMiddleware = statusOfMiddlewareError(
      exception instanceof HttpException ? exception.cause : exception,
    );
    if (fromMiddleware !== undefined) {
      if (
        fromMiddleware.type === 'entity.parse.failed' ||
        fromMiddleware.type === 'encoding.unsupported'
      ) {
        return problemFor(400, {
          code: ProblemCodes.badRequest,
          detail: 'The request body is not valid JSON.',
        });
      }
      return problemFor(fromMiddleware.status);
    }
    if (exception instanceof HttpException) {
      // Nest's own exceptions (404 for an unknown route, ...): only the status is used, never the message.
      return problemFor(exception.getStatus());
    }
    return problemFor(500);
  }
}
