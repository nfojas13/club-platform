import {
  Body,
  Controller,
  Delete,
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
import { PlacesService } from './places.service.js';
import {
  createHostGroupBody,
  createLayoutBody,
  listStationsQuery,
  pageQuery,
  updateHostGroupBody,
  updateLayoutBody,
  updateStationBody,
  versionQuery,
} from './validation.js';

/** The branch of the path, as the guard resolved it. */
const BRANCH = { resources: [{ type: 'branch', param: 'branchId' }] };
/** And the record, which has to be of that branch. */
const record = (type: string, param: string) => ({
  resources: [...BRANCH.resources, { type, param }],
});
const GROUP = record('host_group', 'hostGroupId');
const STATION = record('station', 'stationId');
const LAYOUT = record('layout', 'layoutId');
const branchOf = (caller: CallerContext) => caller.branchId as string;

@Controller('branches/:branchId/host-groups')
@UseInterceptors(NoStoreInterceptor)
export class HostGroupsController {
  constructor(@Inject(PlacesService) private readonly service: PlacesService) {}

  @Get()
  @RequirePermission('hosts.view', 'branch-filtered', BRANCH)
  list(
    @Caller() caller: CallerContext,
    @Query(new ZodValidationPipe(pageQuery)) query: z.output<typeof pageQuery>,
  ) {
    return this.service.listGroups(branchOf(caller), query);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('hosts.manage', 'branch-filtered', BRANCH)
  create(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodValidationPipe(createHostGroupBody)) body: z.output<typeof createHostGroupBody>,
  ) {
    return this.service.createGroup(
      callerOf(caller),
      parseIdempotencyKey(key),
      branchOf(caller),
      body,
    );
  }

  @Patch(':hostGroupId')
  @RequirePermission('hosts.manage', 'branch-filtered', GROUP)
  update(
    @Caller() caller: CallerContext,
    @Param('hostGroupId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(updateHostGroupBody)) body: z.output<typeof updateHostGroupBody>,
  ) {
    return this.service.updateGroup(callerOf(caller), branchOf(caller), id, body);
  }

  @Delete(':hostGroupId')
  @HttpCode(204)
  @RequirePermission('hosts.manage', 'branch-filtered', GROUP)
  remove(
    @Caller() caller: CallerContext,
    @Param('hostGroupId', EntityIdPipe) id: string,
    @Query(new ZodValidationPipe(versionQuery)) query: z.output<typeof versionQuery>,
  ) {
    return this.service.deleteGroup(callerOf(caller), branchOf(caller), id, query.version);
  }
}

@Controller('branches/:branchId/stations')
@UseInterceptors(NoStoreInterceptor)
export class StationsController {
  constructor(@Inject(PlacesService) private readonly service: PlacesService) {}

  @Get()
  @RequirePermission('hosts.view', 'branch-filtered', BRANCH)
  list(
    @Caller() caller: CallerContext,
    @Query(new ZodValidationPipe(listStationsQuery)) query: z.output<typeof listStationsQuery>,
  ) {
    return this.service.listStations(branchOf(caller), query);
  }

  @Patch(':stationId')
  @RequirePermission('hosts.manage', 'branch-filtered', STATION)
  update(
    @Caller() caller: CallerContext,
    @Param('stationId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(updateStationBody)) body: z.output<typeof updateStationBody>,
  ) {
    return this.service.updateStation(callerOf(caller), branchOf(caller), id, body);
  }

  @Delete(':stationId')
  @HttpCode(204)
  @RequirePermission('hosts.manage', 'branch-filtered', STATION)
  retire(
    @Caller() caller: CallerContext,
    @Param('stationId', EntityIdPipe) id: string,
    @Query(new ZodValidationPipe(versionQuery)) query: z.output<typeof versionQuery>,
  ) {
    return this.service.retireStation(callerOf(caller), branchOf(caller), id, query.version);
  }
}

@Controller('branches/:branchId/layouts')
@UseInterceptors(NoStoreInterceptor)
export class LayoutsController {
  constructor(@Inject(PlacesService) private readonly service: PlacesService) {}

  @Get()
  @RequirePermission('hosts.view', 'branch-filtered', BRANCH)
  list(
    @Caller() caller: CallerContext,
    @Query(new ZodValidationPipe(pageQuery)) query: z.output<typeof pageQuery>,
  ) {
    return this.service.listLayouts(branchOf(caller), query);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('hosts.manage', 'branch-filtered', BRANCH)
  create(
    @Caller() caller: CallerContext,
    @Headers('idempotency-key') key: string | undefined,
    @Body(new ZodValidationPipe(createLayoutBody)) body: z.output<typeof createLayoutBody>,
  ) {
    return this.service.createLayout(
      callerOf(caller),
      parseIdempotencyKey(key),
      branchOf(caller),
      body,
    );
  }

  @Patch(':layoutId')
  @RequirePermission('hosts.manage', 'branch-filtered', LAYOUT)
  update(
    @Caller() caller: CallerContext,
    @Param('layoutId', EntityIdPipe) id: string,
    @Body(new ZodValidationPipe(updateLayoutBody)) body: z.output<typeof updateLayoutBody>,
  ) {
    return this.service.updateLayout(callerOf(caller), branchOf(caller), id, body);
  }

  @Delete(':layoutId')
  @HttpCode(204)
  @RequirePermission('hosts.manage', 'branch-filtered', LAYOUT)
  remove(
    @Caller() caller: CallerContext,
    @Param('layoutId', EntityIdPipe) id: string,
    @Query(new ZodValidationPipe(versionQuery)) query: z.output<typeof versionQuery>,
  ) {
    return this.service.deleteLayout(callerOf(caller), branchOf(caller), id, query.version);
  }
}
