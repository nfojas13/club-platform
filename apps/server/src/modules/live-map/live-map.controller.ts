import { Controller, Get, Inject, UseInterceptors } from '@nestjs/common';
import { Caller, RequirePermission, type CallerContext } from '../../auth/permissions/index.js';
import { NoStoreInterceptor } from '../operators/index.js';
import { LiveMapService } from './live-map.service.js';

@Controller('branches/:branchId/live-map')
@UseInterceptors(NoStoreInterceptor)
export class LiveMapController {
  constructor(@Inject(LiveMapService) private readonly service: LiveMapService) {}

  @Get()
  @RequirePermission('hosts.view', 'branch-filtered', {
    resources: [{ type: 'branch', param: 'branchId' }],
  })
  get(@Caller() caller: CallerContext) {
    return this.service.get(caller.branchId as string);
  }
}
