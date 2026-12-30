import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Patch,
  Post,
  Put,
  Req,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import type { Request } from 'express';
import type { z } from 'zod';
import {
  Caller,
  CallingDevice,
  DeviceOnly,
  RequirePermission,
  type CallerContext,
  type DeviceCaller,
} from '../../auth/permissions/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { RateLimitedFilter } from '../auth/index.js';
import { NoStoreInterceptor, callerOf } from '../operators/index.js';
import { PcSettingsService } from './pc-settings.service.js';
import { StaffUnlockService } from './staff-unlock.service.js';
import { pcSettingsBody, staffCodeBody, staffUnlockBody } from './validation.js';

const BRANCH = { resources: [{ type: 'branch', param: 'branchId' }] };

@Controller('branches/:branchId/pc-settings')
@UseInterceptors(NoStoreInterceptor)
@UseFilters(RateLimitedFilter)
export class PcSettingsController {
  constructor(@Inject(PcSettingsService) private readonly service: PcSettingsService) {}

  @Get()
  @RequirePermission('hosts.view', 'branch-filtered', BRANCH)
  get(@Caller() caller: CallerContext) {
    return this.service.get(caller.branchId as string);
  }

  @Patch()
  @RequirePermission('devices.manage', 'branch-filtered', BRANCH)
  update(
    @Caller() caller: CallerContext,
    @Body(new ZodValidationPipe(pcSettingsBody)) body: z.output<typeof pcSettingsBody>,
  ) {
    return this.service.update(callerOf(caller), caller.branchId as string, body);
  }

  @Put('staff-code')
  @RequirePermission('devices.manage', 'branch-filtered', BRANCH)
  setStaffCode(
    @Caller() caller: CallerContext,
    @Body(new ZodValidationPipe(staffCodeBody)) body: z.output<typeof staffCodeBody>,
  ) {
    return this.service.setStaffCode(callerOf(caller), caller.branchId as string, body);
  }
}

@Controller('client')
@UseInterceptors(NoStoreInterceptor)
@UseFilters(RateLimitedFilter)
export class StaffUnlockController {
  constructor(@Inject(StaffUnlockService) private readonly service: StaffUnlockService) {}

  @Post('staff-unlock')
  @HttpCode(204)
  @DeviceOnly()
  unlock(
    @CallingDevice() device: DeviceCaller,
    @Req() request: Request,
    @Body(new ZodValidationPipe(staffUnlockBody)) body: z.output<typeof staffUnlockBody>,
  ) {
    return this.service.unlock(device, body.staffCode, request.ip);
  }
}
