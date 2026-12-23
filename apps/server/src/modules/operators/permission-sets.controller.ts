import {
  Body,
  Controller,
  Delete,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  UseInterceptors,
} from '@nestjs/common';
import type { z } from 'zod';
import { Caller, RequirePermission, type CallerContext } from '../../auth/permissions/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { parseIdempotencyKey } from '../../db/index.js';
import { NoStoreInterceptor, callerOf } from './operators.controller.js';
import { PermissionSetsService } from './permission-sets.service.js';
import {
  createPermissionSetBody,
  updatePermissionSetBody,
  versionQuery,
} from './permission-sets.validation.js';
import { OperatorIdPipe as EntityIdPipe } from './validation.js';

/** The changes to `/permission-sets` (P1-18); the list is with the catalogue of P1-17. */
@Controller('permission-sets')
@UseInterceptors(NoStoreInterceptor)
export class PermissionSetsController {
  constructor(@Inject(PermissionSetsService) private readonly service: PermissionSetsService) {}

  @Post()
  @HttpCode(201)
  @RequirePermission('permission_sets.manage', 'organization')
  create(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(createPermissionSetBody))
    body: z.output<typeof createPermissionSetBody>,
  ) {
    return this.service.create(callerOf(caller), parseIdempotencyKey(idempotencyKey), body);
  }

  @Patch(':permissionSetId')
  @RequirePermission('permission_sets.manage', 'organization')
  update(
    @Caller() caller: CallerContext,
    @Param('permissionSetId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(updatePermissionSetBody))
    body: z.output<typeof updatePermissionSetBody>,
  ) {
    return this.service.update(callerOf(caller), id, body);
  }

  @Delete(':permissionSetId')
  @HttpCode(204)
  @RequirePermission('permission_sets.manage', 'organization')
  async delete(
    @Caller() caller: CallerContext,
    @Param('permissionSetId', EntityIdPipe) id: string,
    @Query(new ZodValidationPipe(versionQuery)) query: z.output<typeof versionQuery>,
  ) {
    await this.service.delete(callerOf(caller), id, query.version);
  }
}
