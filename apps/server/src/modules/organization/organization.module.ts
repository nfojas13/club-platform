import { Module, type DynamicModule } from '@nestjs/common';
import { BranchUsageRegistry } from './branch-usage.js';
import { BranchesController, OrganizationController } from './organization.controller.js';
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
      controllers: [OrganizationController, BranchesController],
      providers: [OrganizationService, BranchUsageRegistry],
      exports: [BranchUsageRegistry],
    };
  }
}
