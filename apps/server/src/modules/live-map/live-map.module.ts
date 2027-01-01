import { Module, type DynamicModule } from '@nestjs/common';
import { LiveMapController } from './live-map.controller.js';
import { LiveMapService } from './live-map.service.js';

/**
 * The live map (P2-14). Needs the global modules `DatabaseModule`, access control, `DevicesModule`
 * (`LiveHosts`) and `RealtimeModule` (`MapChannel`), and `OrganizationModule`, which registers the
 * `branch` resolver.
 */
@Module({})
export class LiveMapModule {
  static register(): DynamicModule {
    return {
      module: LiveMapModule,
      controllers: [LiveMapController],
      providers: [LiveMapService],
    };
  }
}
