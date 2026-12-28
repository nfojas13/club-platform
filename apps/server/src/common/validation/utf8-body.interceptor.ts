import { isUtf8 } from 'node:buffer';
import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import type { Observable } from 'rxjs';
import { ProblemCodes, ProblemException } from '../errors/problem.js';

/**
 * The body parser silently replaces a byte that is not UTF-8 with U+FFFD, so a client with the wrong
 * encoding would be told that its password is wrong (and collect a failed attempt for it). Refuse
 * such a body instead. An interceptor runs after the permission guard and before the pipes.
 * Form-encoded bodies are checked too, on their bytes only: percent-encoded text that is not UTF-8
 * is plain ASCII on the wire and passes. Needs `rawBody: true` on the application.
 */
@Injectable()
export class Utf8BodyInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request & { rawBody?: Buffer }>();
    // A request that names another charset (utf-16) is decoded as that charset, and is left alone.
    const charset = /;\s*charset="?([^";\s]+)/i.exec(req.headers['content-type'] ?? '')?.[1];
    if (
      req.rawBody !== undefined &&
      (charset === undefined || charset.toLowerCase() === 'utf-8') &&
      !isUtf8(req.rawBody)
    ) {
      throw new ProblemException(
        400,
        ProblemCodes.badRequest,
        'The request body is not valid UTF-8.',
      );
    }
    return next.handle();
  }
}
