import {
  Inject,
  Injectable,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { HOST_SOCKET_PATH, type HostCommandData } from '@club/contracts';
import { isIP } from 'node:net';
import type { Logger } from 'pino';
import { LOGGER } from '../../common/tokens.js';
import { hostRepository } from '../../db/host-repository.js';
import { Database } from '../../db/index.js';
import { stationActionsRepository } from '../../db/station-actions-repository.js';
import { AuditService } from '../audit/index.js';
import { AUTH_CLOCK, DeviceTokenService, normalizeIp, type AuthClock } from '../auth/index.js';
import { UpgradeRoutes } from '../realtime/index.js';
import { DeviceRate } from './device-rate.js';
import type { DevicesConfig } from './devices.config.js';
import { DEVICES_CONFIG } from './devices.tokens.js';
import { admitHost } from './host-admission.js';
import { HostGateway, timedInShare } from './host-gateway.js';
import { LiveHosts } from './live-hosts.js';
import { PcShare } from './pc-share.js';
import { RecoveryReports } from './recovery-reports.service.js';

/**
 * The host socket on the API (P2-10). `RealtimeModule` owns the server's `upgrade` event and hands
 * this the requests for its path; without that module there is no host socket. `LiveHosts` is
 * told of the one accepted socket of each PC (P2-38).
 */
@Injectable()
export class HostSockets implements OnModuleInit, OnModuleDestroy {
  #gateway: HostGateway | undefined;

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PcShare) private readonly share: PcShare,
    @Inject(DeviceRate) private readonly rate: DeviceRate,
    @Inject(DeviceTokenService) private readonly tokens: DeviceTokenService,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock,
    @Inject(DEVICES_CONFIG) private readonly config: DevicesConfig,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(LiveHosts) private readonly live: LiveHosts,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(RecoveryReports) private readonly recovery: RecoveryReports,
    @Optional() @Inject(UpgradeRoutes) private readonly routes?: UpgradeRoutes,
  ) {}

  onModuleInit(): void {
    const check = (pairs: readonly { deviceId: string; setupKeyId: string }[]) =>
      this.database.withTransaction({ isolation: 'read committed', readOnly: true }, (tx) =>
        hostRepository.check(tx, pairs),
      );
    this.#gateway = new HostGateway({
      verifyToken: (token, now) => this.tokens.verifyWithExpiry(token, now),
      clock: this.clock,
      mayRead: (deviceId) => this.rate.take(deviceId),
      // The sweep is one query at a time and outside the PCs' share: a flood of PCs asking must
      // not stop the check that shuts a revoked one out.
      check,
      checkOne: async (identity, claim, renewal) => {
        const { result, startedAt } = await timedInShare(
          this.share,
          this.database,
          (tx) => admitHost(tx, identity, claim, this.audit, renewal),
          { readOnly: false },
        );
        return { ...result, startedAt };
      },
      live: this.live,
      recoveryUsed: (identity, sessionId) => this.recovery.report(identity, sessionId),
      commandResult: ({ deviceId }, commandId, outcome) =>
        this.share.run(() =>
          this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
            stationActionsRepository.recordResult(tx, commandId, outcome, deviceId),
          ),
        ),
      report: (reports) =>
        this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
          hostRepository.report(tx, reports),
        ),
      address: (raw) => {
        const ip = raw?.split('%')[0] ?? '';
        return { key: normalizeIp(raw), ip: isIP(ip) === 0 ? null : ip };
      },
      upgradeBurst: this.config.hostUpgradeBurst,
      upgradesPerSecond: this.config.hostUpgradesPerSecond,
      minClientVersion: this.config.minClientVersion,
      logger: this.logger,
    });
    this.#gateway.start();
    const gateway = this.#gateway;
    this.routes?.add(HOST_SOCKET_PATH, (request, socket, head, ip) =>
      gateway.upgrade(request, socket, head, ip),
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.#gateway?.stop();
  }

  /** See `HostGateway.sendCommand`. Call it only after the command is committed. */
  sendCommand(deviceId: string, socketId: string, data: HostCommandData): boolean {
    return this.#gateway?.sendCommand(deviceId, socketId, data) ?? false;
  }

  /** After a setup key is revoked (committed). */
  closeSetupKey(setupKeyId: string): void {
    this.#gateway?.closeSetupKey(setupKeyId);
  }
}
