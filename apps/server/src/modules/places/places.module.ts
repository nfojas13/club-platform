import { Module, type DynamicModule } from '@nestjs/common';
import {
  HostGroupsController,
  LayoutsController,
  StationsController,
} from './places.controller.js';
import { PlacesService } from './places.service.js';

/**
 * Needs the global modules `DatabaseModule`, `AuditModule` and access control, and
 * `OrganizationModule`, which registers the `branch` resolver.
 */
@Module({})
export class PlacesModule {
  static register(): DynamicModule {
    return {
      module: PlacesModule,
      controllers: [HostGroupsController, StationsController, LayoutsController],
      providers: [PlacesService],
    };
  }
}
