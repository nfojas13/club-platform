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
  CallingDevice,
  DeviceOnly,
  Public,
  RequirePermission,
  type CallerContext,
  type DeviceCaller,
} from '../../auth/permissions/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { parseIdempotencyKey } from '../../db/index.js';
import { RateLimitedFilter } from '../auth/index.js';
import { EntityIdPipe, NoStoreInterceptor, callerOf, pageQuery } from '../operators/index.js';
import { DeviceAddingService } from './device-adding.service.js';
import { DeviceAuthService } from './device-auth.service.js';
import { DevicesAdminService } from './devices-admin.service.js';
import { PcBodyGuard } from './pc-body.guard.js';
import { PcRateGuard } from './pc-rate.guard.js';
import { SetupCodesService } from './setup-codes.service.js';
import {
  changeDeviceBody,
  deviceListQuery,
  helloBody,
  proofQuery,
  replaceDeviceBody,
  tokenBody,
} from './validation.js';

/** The address the server saw, as `inet` takes it. */
function addressOf(ip: string | undefined): string | null {
  const address = ip?.split('%')[0] ?? '';
  return isIP(address) === 0 ? null : address;
}

/**
 * The routes of a PC: proof, hello and token need no sign-in, the setup key is what they need
 * (P2-06, P2-35); `me` needs the device token.
 */
@Controller('devices')
@UseInterceptors(NoStoreInterceptor)
@UseFilters(RateLimitedFilter)
export class DevicesController {
  constructor(
    @Inject(DeviceAddingService) private readonly service: DeviceAddingService,
    @Inject(DeviceAuthService) private readonly auth: DeviceAuthService,
  ) {}

  @Post('token')
  @HttpCode(200)
  @Public()
  @UseGuards(PcRateGuard, PcBodyGuard)
  token(@Body(new ZodValidationPipe(tokenBody)) body: z.output<typeof tokenBody>) {
    return this.auth.issue(body);
  }

  @Get('me')
  @DeviceOnly()
  me(@CallingDevice() device: DeviceCaller) {
    const { deviceId, branchId, stationId, stationNumber, stationName } = device;
    return { deviceId, branchId, stationId, stationNumber, stationName };
  }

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
/** And the PC, which has to be of that branch. */
const DEVICE = { resources: [...BRANCH.resources, { type: 'device', param: 'deviceId' }] };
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

@Controller('branches/:branchId/devices')
@UseInterceptors(NoStoreInterceptor)
export class BranchDevicesController {
  constructor(@Inject(DevicesAdminService) private readonly service: DevicesAdminService) {}

  @Get()
  @RequirePermission('hosts.view', 'branch-filtered', BRANCH)
  list(
    @Caller() caller: CallerContext,
    @Query(new ZodValidationPipe(deviceListQuery)) query: z.output<typeof deviceListQuery>,
  ) {
    return this.service.list(caller.branchId as string, {
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.status === undefined ? {} : { status: query.status }),
    });
  }

  @Post(':deviceId/block')
  @HttpCode(200)
  @RequirePermission('devices.manage', 'branch-filtered', DEVICE)
  block(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('deviceId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(changeDeviceBody)) body: z.output<typeof changeDeviceBody>,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    return this.service.block(callerOf(caller), key, caller.branchId as string, id, body);
  }

  @Post(':deviceId/allow')
  @HttpCode(200)
  @RequirePermission('devices.manage', 'branch-filtered', DEVICE)
  allow(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('deviceId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(changeDeviceBody)) body: z.output<typeof changeDeviceBody>,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    return this.service.allow(callerOf(caller), key, caller.branchId as string, id, body);
  }

  @Post(':deviceId/remove')
  @HttpCode(200)
  @RequirePermission('devices.manage', 'branch-filtered', DEVICE)
  remove(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('deviceId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(changeDeviceBody)) body: z.output<typeof changeDeviceBody>,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    return this.service.remove(callerOf(caller), key, caller.branchId as string, id, body);
  }

  @Post(':deviceId/replace')
  @HttpCode(200)
  @RequirePermission('devices.manage', 'branch-filtered', DEVICE)
  replace(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Param('deviceId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(replaceDeviceBody)) body: z.output<typeof replaceDeviceBody>,
  ) {
    const key = parseIdempotencyKey(idempotencyKey);
    return this.service.replace(callerOf(caller), key, caller.branchId as string, id, body);
  }
}
