import { Controller, Get, Header, Inject, Query, UseGuards } from '@nestjs/common';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { AuditViewPlaceholderGuard } from './audit-view.guard.js';
import { auditListQuerySchema, type AuditListQueryInput } from './audit-query.js';
import { CallerAuditScope } from './audit-scope.js';
import { AuditService, type AuditPageView, type AuditScope } from './audit.service.js';

@Controller('audit-log')
export class AuditController {
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  /**
   * Contract `listAuditLog`. TEMPORARY: the guard is a placeholder until P1-16, which supplies the
   * real `audit.view` check and sets the caller's branches as the scope on the request.
   */
  @Get()
  @UseGuards(AuditViewPlaceholderGuard)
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
