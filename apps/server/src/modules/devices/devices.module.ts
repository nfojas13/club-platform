import { Module, type DynamicModule } from '@nestjs/common';
import { ClientSessionController } from './client-session.controller.js';
import { ClientSessionService } from './client-session.service.js';
import { DeviceAddingService } from './device-adding.service.js';
import { DeviceRate } from './device-rate.js';
import { DeviceAuthService } from './device-auth.service.js';
import { DevicesAdminService } from './devices-admin.service.js';
import type { DevicesConfig } from './devices.config.js';
import {
  BranchDevicesController,
  DevicesController,
  SetupCodesController,
} from './devices.controller.js';
import { DEVICES_CONFIG } from './devices.tokens.js';
import { HostSockets } from './host-sockets.service.js';
import { LanHelperClient } from './lan-helper.client.js';
import { LiveHosts } from './live-hosts.js';
import { LostSessions } from './lost-sessions.service.js';
import { PcSettingsController, StaffUnlockController } from './pc-settings.controller.js';
import { PcSettingsService } from './pc-settings.service.js';
import { PcBodyGuard } from './pc-body.guard.js';
import { PcRateGuard } from './pc-rate.guard.js';
import { PcShare } from './pc-share.js';
import { RecoveryReports } from './recovery-reports.service.js';
import { SetupCodesService } from './setup-codes.service.js';
import { StaffUnlockService } from './staff-unlock.service.js';
import {
  StationActionsController,
  StationSessionsController,
} from './station-actions.controller.js';
import { StationActionsService } from './station-actions.service.js';

/**
 * PCs: adding and setup codes (P2-06), tokens and managing them (P2-35), the branch's PC
 * settings and staff code (P2-08), sign-in at a PC (P2-11), what staff do to a seat (P2-13), and the host socket (P2-10), which `RealtimeModule` puts on the
 * server. Needs what `OrganizationModule` needs, and that module.
 */
@Module({})
export class DevicesModule {
  static register(options: { readonly config: DevicesConfig }): DynamicModule {
    return {
      module: DevicesModule,
      // Global: the live map asks `LiveHosts` which PCs are connected.
      global: true,
      controllers: [
        DevicesController,
        SetupCodesController,
        BranchDevicesController,
        PcSettingsController,
        StaffUnlockController,
        ClientSessionController,
        StationActionsController,
        StationSessionsController,
      ],
      providers: [
        { provide: DEVICES_CONFIG, useValue: options.config },
        DeviceAddingService,
        DeviceAuthService,
        DevicesAdminService,
        DeviceRate,
        HostSockets,
        LanHelperClient,
        LiveHosts,
        LostSessions,
        PcShare,
        RecoveryReports,
        SetupCodesService,
        PcSettingsService,
        StaffUnlockService,
        ClientSessionService,
        StationActionsService,
        PcRateGuard,
        PcBodyGuard,
      ],
      exports: [DeviceAuthService, LiveHosts],
    };
  }
}
