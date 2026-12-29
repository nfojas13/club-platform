import { Module, type DynamicModule } from '@nestjs/common';
import { DeviceAddingService } from './device-adding.service.js';
import type { DevicesConfig } from './devices.config.js';
import { DevicesController, SetupCodesController } from './devices.controller.js';
import { DEVICES_CONFIG } from './devices.tokens.js';
import { PcBodyGuard } from './pc-body.guard.js';
import { PcRateGuard } from './pc-rate.guard.js';
import { SetupCodesService } from './setup-codes.service.js';

/** Adding PCs and setup codes (P2-06). Needs what `OrganizationModule` needs, and that module. */
@Module({})
export class DevicesModule {
  static register(options: { readonly config: DevicesConfig }): DynamicModule {
    return {
      module: DevicesModule,
      controllers: [DevicesController, SetupCodesController],
      providers: [
        { provide: DEVICES_CONFIG, useValue: options.config },
        DeviceAddingService,
        SetupCodesService,
        PcRateGuard,
        PcBodyGuard,
      ],
    };
  }
}
