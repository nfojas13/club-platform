import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../../common/tokens.js';
import type { AppConfig } from '../../common/config/config.js';
import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';
import type { AuditRequest } from './audit-scope.js';
import type { AuditScope } from './audit.service.js';
import { AUDIT_PLACEHOLDER_ACCESS, AUDIT_PLACEHOLDER_SCOPE } from './audit.tokens.js';

/**
 * TEMPORARY, REMOVE IN P1-16.
 *
 * There is no operator login yet (P1-14, P1-15) and no permission guard (P1-16), so nobody can
 * prove `audit.view`. Until then the endpoint is closed: it answers 401 to every request, and
 * the guard never lets anything through outside the `test` environment. P1-16 replaces this
 * class with the permission guard (`audit.view`, branch-filtered, contract `x-required-permission`)
 * and passes the caller's branches to `AuditService.list` as the `scope`. The controller is the only
 * place that names it.
 *
 * The one exception is for the tests of this module, which register the module with
 * `placeholderAccess: 'open-for-tests'`; the module refuses that value outside NODE_ENV=test.
 */
@Injectable()
export class AuditViewPlaceholderGuard implements CanActivate {
  constructor(
    @Inject(AUDIT_PLACEHOLDER_ACCESS) private readonly access: 'denied' | 'open-for-tests',
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(AUDIT_PLACEHOLDER_SCOPE) private readonly scope: AuditScope,
  ) {
    if (access === 'open-for-tests' && config.nodeEnv !== 'test') {
      throw new Error('The audit placeholder guard cannot be opened outside NODE_ENV=test.');
    }
  }

  canActivate(context: ExecutionContext): boolean {
    if (this.access === 'denied') {
      throw new ProblemException(401, ProblemCodes.unauthenticated);
    }
    // The real guard sets the branches the caller holds audit.view in.
    context.switchToHttp().getRequest<AuditRequest>().auditScope = this.scope;
    return true;
  }
}
