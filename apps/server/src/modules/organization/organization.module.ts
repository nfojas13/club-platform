import { Module, type DynamicModule } from '@nestjs/common';
import { OutboxModule } from '../../outbox/index.js';
import { BranchUsageRegistry } from './branch-usage.js';
import {
  BranchesController,
  OrganizationController,
  TimeZonesController,
} from './organization.controller.js';
import { OrganizationService } from './organization.service.js';

/**
 * Needs what `OperatorsModule` needs. Global, so that the modules of later phases can register with
 * `BranchUsageRegistry`.
 */
@Module({})
export class OrganizationModule {
  static register(): DynamicModule {
    return {
      module: OrganizationModule,
      global: true,
      // Branch changes are published to the outbox. `Database` is global, so nothing is imported.
      imports: [OutboxModule.forProducers({ imports: [] })],
      controllers: [OrganizationController, TimeZonesController, BranchesController],
      providers: [OrganizationService, BranchUsageRegistry],
      exports: [BranchUsageRegistry],
    };
  }
}
