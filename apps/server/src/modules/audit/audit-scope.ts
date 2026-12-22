import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { AuditScope } from './audit.service.js';

/** A request after the guard of the audit endpoint: the guard sets the scope the caller may read. */
export type AuditRequest = Request & { auditScope?: AuditScope };

/**
 * The scope that the permission guard decided for this request. A route that reads it without a
 * guard that set it fails with an error, not with a wide scope.
 */
export const CallerAuditScope = createParamDecorator((_data: unknown, ctx: ExecutionContext) => {
  const scope = ctx.switchToHttp().getRequest<AuditRequest>().auditScope;
  if (scope === undefined) throw new Error('No audit scope on the request: the guard did not run');
  return scope;
});
