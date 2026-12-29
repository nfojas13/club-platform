import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { ProblemException } from '../../common/errors/problem.js';

/** A hello is a few hundred bytes. */
export const PC_BODY_LIMIT_BYTES = 2_048;

/**
 * Refuses a large body on a public PC route before anything looks at it. The body parser of the
 * whole API has already read it, up to its own limit: no route gets a parser of its own, because
 * nothing outside the controllers handles requests (access-gate.test.ts).
 */
@Injectable()
export class PcBodyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request & { rawBody?: Buffer }>();
    if ((request.rawBody?.length ?? 0) > PC_BODY_LIMIT_BYTES) {
      throw new ProblemException(413, 'payload_too_large');
    }
    return true;
  }
}
