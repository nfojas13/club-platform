import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  UseInterceptors,
} from '@nestjs/common';
import type { z } from 'zod';
import { Caller, RequirePermission, type CallerContext } from '../../auth/permissions/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { parseIdempotencyKey } from '../../db/index.js';
import { EntityIdPipe, NoStoreInterceptor, callerOf } from '../operators/index.js';
import { StationActionsService } from './station-actions.service.js';
import {
  endSessionBody,
  serviceStateBody,
  startSessionBody,
  stationCommandBody,
} from './validation.js';

/** The branch of the path, as the guard resolved it, and a record that has to be of that branch. */
const record = (type: string, param: string) => ({
  resources: [
    { type: 'branch', param: 'branchId' },
    { type, param },
  ],
});
const STATION = record('station', 'stationId');
const SESSION = record('play_session', 'playSessionId');
const branchOf = (caller: CallerContext) => caller.branchId as string;

@Controller('branches/:branchId/stations/:stationId')
@UseInterceptors(NoStoreInterceptor)
export class StationActionsController {
  constructor(@Inject(StationActionsService) private readonly service: StationActionsService) {}

  @Post('sessions')
  @HttpCode(201)
  @RequirePermission('sessions.manage', 'branch-filtered', STATION)
  start(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') key: string | undefined,
    @Param('stationId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(startSessionBody)) body: z.output<typeof startSessionBody>,
  ) {
    const parsed = parseIdempotencyKey(key);
    return this.service.start(callerOf(caller), parsed, branchOf(caller), id, body);
  }

  @Post('commands')
  @HttpCode(200)
  @RequirePermission('hosts.control', 'branch-filtered', STATION)
  command(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') key: string | undefined,
    @Param('stationId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(stationCommandBody)) body: z.output<typeof stationCommandBody>,
  ) {
    const parsed = parseIdempotencyKey(key);
    return this.service.command(callerOf(caller), parsed, branchOf(caller), id, body);
  }

  @Post('service-state')
  @HttpCode(200)
  @RequirePermission('hosts.control', 'branch-filtered', STATION)
  serviceState(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') key: string | undefined,
    @Param('stationId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(serviceStateBody)) body: z.output<typeof serviceStateBody>,
  ) {
    const parsed = parseIdempotencyKey(key);
    return this.service.setServiceState(callerOf(caller), parsed, branchOf(caller), id, body);
  }
}

@Controller('branches/:branchId/sessions')
@UseInterceptors(NoStoreInterceptor)
export class StationSessionsController {
  constructor(@Inject(StationActionsService) private readonly service: StationActionsService) {}

  @Post(':playSessionId/end')
  @HttpCode(200)
  @RequirePermission('sessions.manage', 'branch-filtered', SESSION)
  end(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') key: string | undefined,
    @Param('playSessionId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(endSessionBody)) body: z.output<typeof endSessionBody>,
  ) {
    const parsed = parseIdempotencyKey(key);
    return this.service.end(callerOf(caller), parsed, branchOf(caller), id, body);
  }
}
