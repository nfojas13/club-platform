import { isIP } from 'node:net';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import type { Request } from 'express';
import type { z } from 'zod';
import {
  Caller,
  Public,
  RequirePermission,
  type CallerContext,
} from '../../auth/permissions/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { parseIdempotencyKey } from '../../db/index.js';
import { RateLimitedFilter } from '../auth/index.js';
import { EntityIdPipe, NoStoreInterceptor, callerOf, pageQuery } from '../operators/index.js';
import { DeviceAddingService } from './device-adding.service.js';
import { PcBodyGuard } from './pc-body.guard.js';
import { PcRateGuard } from './pc-rate.guard.js';
import { SetupCodesService } from './setup-codes.service.js';
import { helloBody, proofQuery } from './validation.js';

/** The address the server saw, as `inet` takes it. */
function addressOf(ip: string | undefined): string | null {
  const address = ip?.split('%')[0] ?? '';
  return isIP(address) === 0 ? null : address;
}

/** The public routes of a PC (P2-06): no sign-in, the setup key is what they need. */
@Controller('devices')
@UseInterceptors(NoStoreInterceptor)
@UseFilters(RateLimitedFilter)
export class DevicesController {
  constructor(@Inject(DeviceAddingService) private readonly service: DeviceAddingService) {}

  @Get('proof')
  @Public()
  @UseGuards(PcRateGuard)
  proof(@Query(new ZodValidationPipe(proofQuery)) query: z.output<typeof proofQuery>) {
    return this.service.proof(query.keyId, query.nonce);
  }

  @Post('hello')
  @HttpCode(200)
  @Public()
  @UseGuards(PcRateGuard, PcBodyGuard)
  hello(
    @Req() request: Request,
    @Body(new ZodValidationPipe(helloBody)) body: z.output<typeof helloBody>,
  ) {
    const { computerName, ...rest } = body;
    return this.service.hello({
      ...rest,
      ...(computerName === undefined ? {} : { computerName }),
      ipAddress: addressOf(request.ip),
    });
  }
}

/** The branch of the path, as the guard resolved it. */
const BRANCH = { resources: [{ type: 'branch', param: 'branchId' }] };
/** And the code, which has to be of that branch. */
const CODE = { resources: [...BRANCH.resources, { type: 'setup_code', param: 'setupCodeId' }] };

@Controller('branches/:branchId/setup-codes')
@UseInterceptors(NoStoreInterceptor)
export class SetupCodesController {
  constructor(@Inject(SetupCodesService) private readonly service: SetupCodesService) {}

  @Get()
  @RequirePermission('devices.manage', 'branch-filtered', BRANCH)
  list(
    @Caller() caller: CallerContext,
    @Query(new ZodValidationPipe(pageQuery)) query: z.output<typeof pageQuery>,
  ) {
    return this.service.list(caller.branchId as string, {
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    });
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('devices.manage', 'branch-filtered', BRANCH)
  create(@Caller() caller: CallerContext) {
    return this.service.create(callerOf(caller), caller.branchId as string);
  }

  @Post(':setupCodeId/revoke')
  @HttpCode(200)
  @RequirePermission('devices.manage', 'branch-filtered', CODE)
  revoke(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('setupCodeId', EntityIdPipe) id: string,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    return this.service.revoke(callerOf(caller), key, caller.branchId as string, id);
  }
}
