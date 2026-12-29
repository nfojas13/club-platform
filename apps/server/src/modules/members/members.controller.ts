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
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import type { z } from 'zod';
import { Caller, RequirePermission, type CallerContext } from '../../auth/permissions/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { parseIdempotencyKey } from '../../db/index.js';
import { RateLimitedFilter } from '../auth/index.js';
import { EntityIdPipe, NoStoreInterceptor, callerOf } from '../operators/index.js';
import { MembersService } from './members.service.js';
import {
  changeMemberStatusBody,
  createMemberBody,
  listMembersQuery,
  resetMemberPasswordBody,
  updateMemberBody,
} from './validation.js';

/** Members belong to the whole club (ADR 0027): held in any branch is enough. */
const ANY_BRANCH = { anyBranch: true } as const;

@Controller('customers')
@UseFilters(RateLimitedFilter)
@UseInterceptors(NoStoreInterceptor)
export class MembersController {
  constructor(@Inject(MembersService) private readonly service: MembersService) {}

  @Get()
  @RequirePermission('customers.view', 'branch-filtered', ANY_BRANCH)
  list(@Query(new ZodValidationPipe(listMembersQuery)) query: z.output<typeof listMembersQuery>) {
    return this.service.list(query);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('customers.manage', 'branch-filtered', {
    branchFrom: { source: 'body', field: 'homeBranchId', type: 'branch', required: true },
  })
  create(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body(new ZodValidationPipe(createMemberBody)) body: z.output<typeof createMemberBody>,
  ) {
    return this.service.create(callerOf(caller), parseIdempotencyKey(idempotencyKey), body);
  }

  @Get(':customerId')
  @RequirePermission('customers.view', 'branch-filtered', ANY_BRANCH)
  get(@Param('customerId', EntityIdPipe) id: string) {
    return this.service.get(id);
  }

  @Patch(':customerId')
  @RequirePermission('customers.manage', 'branch-filtered', ANY_BRANCH)
  update(
    @Caller() caller: CallerContext,
    @Param('customerId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(updateMemberBody)) body: z.output<typeof updateMemberBody>,
  ) {
    return this.service.update(callerOf(caller), id, body);
  }

  @Post(':customerId/reset-password')
  @HttpCode(200)
  @RequirePermission('customers.manage', 'branch-filtered', ANY_BRANCH)
  resetPassword(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('customerId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(resetMemberPasswordBody))
    body: z.output<typeof resetMemberPasswordBody>,
  ) {
    return this.service.resetPassword(
      callerOf(caller),
      parseIdempotencyKey(idempotencyKey),
      id,
      body,
    );
  }

  @Post(':customerId/disable')
  @HttpCode(200)
  @RequirePermission('customers.manage', 'branch-filtered', ANY_BRANCH)
  disable(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('customerId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(changeMemberStatusBody))
    body: z.output<typeof changeMemberStatusBody>,
  ) {
    return this.service.disable(callerOf(caller), parseIdempotencyKey(idempotencyKey), id, body);
  }

  @Post(':customerId/enable')
  @HttpCode(200)
  @RequirePermission('customers.manage', 'branch-filtered', ANY_BRANCH)
  enable(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('customerId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(changeMemberStatusBody))
    body: z.output<typeof changeMemberStatusBody>,
  ) {
    return this.service.enable(callerOf(caller), parseIdempotencyKey(idempotencyKey), id, body);
  }
}
