import { Controller, Get, Header, Inject, Query } from '@nestjs/common';
import { RequirePermission } from '../../auth/permissions/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { auditListQuerySchema, type AuditListQueryInput } from './audit-query.js';
import { CallerAuditScope } from './audit-scope.js';
import { AuditService, type AuditPageView, type AuditScope } from './audit.service.js';

@Controller('audit-log')
export class AuditController {
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  /** Contract `listAuditLog`. The scope is the branches the caller holds `audit.view` in. */
  @Get()
  @RequirePermission('audit.view', 'branch-filtered', { list: true })
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  list(
    @Query(new ZodValidationPipe(auditListQuerySchema)) query: AuditListQueryInput,
    @CallerAuditScope() scope: AuditScope,
  ): Promise<AuditPageView> {
    const { limit, ...filters } = query;
    return this.audit.list({ limit: limit ?? 50, ...filters }, scope);
  }
}
