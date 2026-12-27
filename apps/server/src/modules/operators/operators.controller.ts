import {
  Body,
  type CallHandler,
  Controller,
  Delete,
  type ExecutionContext,
  Get,
  Headers,
  HttpCode,
  Inject,
  Injectable,
  type NestInterceptor,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import type { Response } from 'express';
import type { Observable } from 'rxjs';
import type { z } from 'zod';
import { Caller, RequirePermission, type CallerContext } from '../../auth/permissions/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { parseIdempotencyKey } from '../../db/index.js';
import { RateLimitedFilter, setNoStore } from '../auth/index.js';
import { OperatorsService, type CallerRef } from './operators.service.js';
import {
  OperatorIdPipe,
  changeStatusBody,
  createOperatorBody,
  listOperatorsQuery,
  pageQuery,
  replaceAssignmentsBody,
  resetPasswordBody,
  unlockLoginBody,
  updateOperatorBody,
} from './validation.js';

/** Every response of these routes carries `Cache-Control: no-store` and `Pragma: no-cache` (ADR 0017). */
@Injectable()
export class NoStoreInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    setNoStore(context.switchToHttp().getResponse<Response>());
    return next.handle();
  }
}

export const callerOf = (caller: CallerContext): CallerRef => ({
  operatorId: caller.principal.operatorId,
  sessionId: caller.principal.sessionId,
  authVersion: caller.principal.authVersion,
});

const BASE = '/api/v1/operators';

/**
 * `/operators` (P1-17). Every route is organization-level in the contract: the permission guard
 * (P1-16) decides first, and each change decides again in its own transaction under the management
 * lock. Mutating routes that the contract marks idempotent take their scope from the verified
 * principal and the matched route template.
 */
@Controller('operators')
@UseFilters(RateLimitedFilter)
@UseInterceptors(NoStoreInterceptor)
export class OperatorsController {
  constructor(@Inject(OperatorsService) private readonly service: OperatorsService) {}

  @Get()
  @RequirePermission('operators.view', 'organization')
  list(
    @Caller() caller: CallerContext,
    @Query(new ZodValidationPipe(listOperatorsQuery)) query: z.output<typeof listOperatorsQuery>,
  ) {
    return this.service.list(callerOf(caller), query);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('operators.manage', 'organization')
  async create(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(createOperatorBody)) body: z.output<typeof createOperatorBody>,
  ) {
    // After the guard (who) and the body check (what), as the idempotency rules require.
    const key = parseIdempotencyKey(idempotencyKey);
    const ref = callerOf(caller);
    const passwordHash = await this.service.hashTemporaryPassword(body.temporaryPassword);
    return this.service.idempotentCreate(
      ref,
      { key, method: 'POST', routeTemplate: BASE, body, status: 201 },
      (tx) => this.service.createIn(tx, ref, { ...body, passwordHash }),
    );
  }

  @Get(':operatorId')
  @RequirePermission('operators.view', 'organization')
  get(@Caller() caller: CallerContext, @Param('operatorId', OperatorIdPipe) id: string) {
    return this.service.get(callerOf(caller), id);
  }

  @Patch(':operatorId')
  @RequirePermission('operators.manage', 'organization')
  update(
    @Caller() caller: CallerContext,
    @Param('operatorId', OperatorIdPipe) id: string,
    @Body(new ZodValidationPipe(updateOperatorBody)) body: z.output<typeof updateOperatorBody>,
  ) {
    return this.service.update(callerOf(caller), id, body);
  }

  @Post(':operatorId/reset-password')
  @HttpCode(200)
  @RequirePermission('operators.manage', 'organization')
  async resetPassword(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('operatorId', OperatorIdPipe) id: string,
    @Body(new ZodValidationPipe(resetPasswordBody)) body: z.output<typeof resetPasswordBody>,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    const ref = callerOf(caller);
    const passwordHash = await this.service.hashTemporaryPassword(body.temporaryPassword);
    return this.service.idempotent(
      ref,
      {
        key,
        method: 'POST',
        routeTemplate: `${BASE}/:operatorId/reset-password`,
        params: { operatorId: id },
        body,
        status: 200,
      },
      (tx) => this.service.resetPasswordIn(tx, ref, id, { ...body, passwordHash }),
    );
  }

  @Post(':operatorId/disable')
  @HttpCode(200)
  @RequirePermission('operators.manage', 'organization')
  disable(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('operatorId', OperatorIdPipe) id: string,
    @Body(new ZodValidationPipe(changeStatusBody)) body: z.output<typeof changeStatusBody>,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    const ref = callerOf(caller);
    return this.service.idempotent(
      ref,
      {
        key,
        method: 'POST',
        routeTemplate: `${BASE}/:operatorId/disable`,
        params: { operatorId: id },
        body,
        status: 200,
      },
      (tx) => this.service.disableIn(tx, ref, id, body),
    );
  }

  @Post(':operatorId/enable')
  @HttpCode(200)
  @RequirePermission('operators.manage', 'organization')
  enable(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('operatorId', OperatorIdPipe) id: string,
    @Body(new ZodValidationPipe(changeStatusBody)) body: z.output<typeof changeStatusBody>,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    const ref = callerOf(caller);
    return this.service.idempotent(
      ref,
      {
        key,
        method: 'POST',
        routeTemplate: `${BASE}/:operatorId/enable`,
        params: { operatorId: id },
        body,
        status: 200,
      },
      (tx) => this.service.enableIn(tx, ref, id, body),
    );
  }

  @Post(':operatorId/unlock-login')
  @HttpCode(204)
  @RequirePermission('operators.manage', 'organization')
  async unlockLogin(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('operatorId', OperatorIdPipe) id: string,
    @Body(new ZodValidationPipe(unlockLoginBody)) body: z.output<typeof unlockLoginBody>,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    await this.service.unlockLogin(callerOf(caller), id, {
      key,
      routeTemplate: `${BASE}/:operatorId/unlock-login`,
      body,
    });
  }

  @Get(':operatorId/sessions')
  @RequirePermission('operators.manage', 'organization')
  listSessions(
    @Param('operatorId', OperatorIdPipe) id: string,
    @Query(new ZodValidationPipe(pageQuery)) query: z.output<typeof pageQuery>,
  ) {
    return this.service.listSessions(id, query);
  }

  @Delete(':operatorId/sessions')
  @HttpCode(204)
  @RequirePermission('operators.manage', 'organization')
  async revokeSessions(
    @Caller() caller: CallerContext,
    @Param('operatorId', OperatorIdPipe) id: string,
  ) {
    await this.service.revokeSessions(callerOf(caller), id);
  }

  @Put(':operatorId/assignments')
  @RequirePermission('operators.manage', 'organization')
  replaceAssignments(
    @Caller() caller: CallerContext,
    @Param('operatorId', OperatorIdPipe) id: string,
    @Body(new ZodValidationPipe(replaceAssignmentsBody))
    body: z.output<typeof replaceAssignmentsBody>,
  ) {
    return this.service.replaceAssignments(callerOf(caller), id, body);
  }
}

/** The reads of `/permissions` and `/permission-sets` (changes: `PermissionSetsController`). */
@Controller()
@UseInterceptors(NoStoreInterceptor)
export class PermissionCatalogueController {
  constructor(@Inject(OperatorsService) private readonly service: OperatorsService) {}

  @Get('permissions')
  @RequirePermission('operators.view', 'organization')
  permissions(
    @Caller() caller: CallerContext,
    @Query(new ZodValidationPipe(pageQuery)) query: z.output<typeof pageQuery>,
  ) {
    return this.service.listPermissions(caller.permissions.isOwner, query);
  }

  @Get('permission-sets')
  @RequirePermission('operators.view', 'organization')
  permissionSets(
    @Caller() caller: CallerContext,
    @Query(new ZodValidationPipe(pageQuery)) query: z.output<typeof pageQuery>,
  ) {
    return this.service.listPermissionSets(callerOf(caller), query);
  }
}
