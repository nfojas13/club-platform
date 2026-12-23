import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { AccessRequest } from '../../auth/permissions/index.js';
import type { AuditScope } from './audit.service.js';

/**
 * The part of the audit log the signed-in caller may read: every branch, or the branches where
 * they hold `audit.view`. A route that reads it without a caller from the permission guard fails
 * with an error, not with a wide scope.
 */
export const CallerAuditScope = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuditScope => {
    const { caller } = ctx.switchToHttp().getRequest<AccessRequest>();
    if (caller === undefined) throw new Error('No caller on the request: the guard did not run');
    const scope = caller.permissions.branchesFor('audit.view');
    return scope.all ? 'all' : { branchIds: scope.branchIds };
  },
);
