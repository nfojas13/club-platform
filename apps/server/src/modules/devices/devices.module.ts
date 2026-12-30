import { Module, type DynamicModule } from '@nestjs/common';
import { DeviceAddingService } from './device-adding.service.js';
import { DeviceAuthService } from './device-auth.service.js';
import { DevicesAdminService } from './devices-admin.service.js';
import type { DevicesConfig } from './devices.config.js';
import {
  BranchDevicesController,
  DevicesController,
  SetupCodesController,
} from './devices.controller.js';
import { DEVICES_CONFIG } from './devices.tokens.js';
import { LiveHosts } from './live-hosts.js';
import { PcBodyGuard } from './pc-body.guard.js';
import { PcRateGuard } from './pc-rate.guard.js';
import { PcShare } from './pc-share.js';
import { SetupCodesService } from './setup-codes.service.js';

/**
 * PCs: adding and setup codes (P2-06), tokens and managing them (P2-35). Needs what
 * `OrganizationModule` needs, and that module.
 */
@Module({})
export class DevicesModule {
  static register(options: { readonly config: DevicesConfig }): DynamicModule {
    return {
      module: DevicesModule,
      controllers: [DevicesController, SetupCodesController, BranchDevicesController],
      providers: [
        { provide: DEVICES_CONFIG, useValue: options.config },
        DeviceAddingService,
        DeviceAuthService,
        DevicesAdminService,
        LiveHosts,
        PcShare,
        SetupCodesService,
        PcRateGuard,
        PcBodyGuard,
      ],
      exports: [DeviceAuthService, LiveHosts],
    };
  }
}
