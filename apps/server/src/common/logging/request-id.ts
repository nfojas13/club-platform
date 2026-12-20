import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Logger } from 'pino';
import { runWithRequestContext } from './request-context.js';

export const REQUEST_ID_HEADER = 'X-Request-Id';

/** A value from a client is used only if it is short and plain; otherwise a new one is made. */
const ACCEPTED_REQUEST_ID = /^[A-Za-z0-9._-]{8,128}$/;

export function resolveRequestId(incoming: string | undefined): string {
  return incoming !== undefined && ACCEPTED_REQUEST_ID.test(incoming) ? incoming : randomUUID();
}

/**
 * First middleware of the API. It fixes the request ID, returns it in the response, makes it
 * available to every log line of the request, and writes one access line when the response ends.
 * The line has the path without the query string (which may carry tokens) and never the body.
 */
export function requestIdMiddleware(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const requestId = resolveRequestId(req.header(REQUEST_ID_HEADER));
    res.setHeader(REQUEST_ID_HEADER, requestId);
    const started = process.hrtime.bigint();
    runWithRequestContext({ requestId }, () => {
      res.on('finish', () => {
        runWithRequestContext({ requestId }, () => {
          logger.info(
            {
              method: req.method,
              path: req.path,
              status: res.statusCode,
              durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
            },
            'request completed',
          );
        });
      });
      next();
    });
  };
}
