import {
  Body,
  Controller,
  Get,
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
import { EntityIdPipe, NoStoreInterceptor, callerOf } from '../operators/index.js';
import { OrganizationService } from './organization.service.js';
import {
  archiveBranchBody,
  createBranchBody,
  listBranchesQuery,
  updateBranchBody,
  updateOrganizationBody,
} from './validation.js';

/** The branch of the path, as the guard resolved it. */
const BRANCH = { resources: [{ type: 'branch', param: 'branchId' }] };

@Controller('organization')
@UseInterceptors(NoStoreInterceptor)
export class OrganizationController {
  constructor(@Inject(OrganizationService) private readonly service: OrganizationService) {}

  @Get()
  @RequirePermission('organization.view', 'organization')
  get(@Caller() caller: CallerContext) {
    return this.service.getOrganization(caller.permissions.isOwner);
  }

  @Patch()
  @RequirePermission('organization.manage', 'organization')
  update(
    @Caller() caller: CallerContext,
    @Body(new ZodValidationPipe(updateOrganizationBody))
    body: z.output<typeof updateOrganizationBody>,
  ) {
    return this.service.updateOrganization(callerOf(caller), body);
  }
}

@Controller('time-zones')
@UseInterceptors(NoStoreInterceptor)
export class TimeZonesController {
  constructor(@Inject(OrganizationService) private readonly service: OrganizationService) {}

  @Get()
  @RequirePermission('organization.view', 'organization')
  list() {
    return this.service.listTimeZones();
  }
}

@Controller('branches')
@UseInterceptors(NoStoreInterceptor)
export class BranchesController {
  constructor(@Inject(OrganizationService) private readonly service: OrganizationService) {}

  @Get()
  @RequirePermission('branches.view', 'branch-filtered', { list: true })
  list(
    @Caller() caller: CallerContext,
    @Query(new ZodValidationPipe(listBranchesQuery)) query: z.output<typeof listBranchesQuery>,
  ) {
    return this.service.listBranches(caller.permissions.branchesFor('branches.view'), query);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('branches.manage', 'organization')
  create(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(createBranchBody)) body: z.output<typeof createBranchBody>,
  ) {
    return this.service.createBranch(callerOf(caller), parseIdempotencyKey(idempotencyKey), body);
  }

  @Get(':branchId')
  @RequirePermission('branches.view', 'branch-filtered', BRANCH)
  get(@Caller() caller: CallerContext) {
    return this.service.getBranch(caller.branchId as string);
  }

  @Patch(':branchId')
  @RequirePermission('branches.manage', 'branch-filtered', BRANCH)
  update(
    @Caller() caller: CallerContext,
    @Body(new ZodValidationPipe(updateBranchBody)) body: z.output<typeof updateBranchBody>,
  ) {
    return this.service.updateBranch(callerOf(caller), caller.branchId as string, body);
  }

  @Post(':branchId/archive')
  @HttpCode(200)
  @RequirePermission('branches.manage', 'organization')
  archive(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('branchId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(archiveBranchBody)) body: z.output<typeof archiveBranchBody>,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    return this.service.archiveBranch(callerOf(caller), key, id, body);
  }
}
