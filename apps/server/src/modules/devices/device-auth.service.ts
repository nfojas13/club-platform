import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { Request } from 'express';
import {
  DEVICE_PROTOCOL,
  type DeviceTokenRequest,
  type DeviceTokenResponse,
} from '@club/contracts';
import { compareClientVersions } from '@club/domain';
import {
  DeviceSourceRegistry,
  type DeviceCaller,
  type DeviceSource,
} from '../../auth/permissions/index.js';
import { ProblemException } from '../../common/errors/problem.js';
import { deviceRepository as repo } from '../../db/device-repository.js';
import { Database, shareBranchPcs } from '../../db/index.js';
import { AUTH_CLOCK, DeviceTokenService, RateLimitedError, type AuthClock } from '../auth/index.js';
import { DeviceRate } from './device-rate.js';
import type { DevicesConfig } from './devices.config.js';
import { DEVICES_CONFIG } from './devices.tokens.js';
import { LiveHosts } from './live-hosts.js';
import { PcShare } from './pc-share.js';
import { setupKeyHash } from './setup-key.js';

const unknown = (): ProblemException => new ProblemException(401, 'device_unknown');
const keyInvalid = (): ProblemException => new ProblemException(401, 'setup_key_invalid');
const duplicate = (): ProblemException => new ProblemException(409, 'duplicate_device');
const statusProblem = (status: 'blocked' | 'removed'): ProblemException =>
  new ProblemException(403, `device_${status}`);

/** Issues device tokens and checks them on every request of a PC (P2-35, ADR 0027). */
@Injectable()
export class DeviceAuthService implements DeviceSource, OnModuleInit {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PcShare) private readonly share: PcShare,
    @Inject(LiveHosts) private readonly live: LiveHosts,
    @Inject(DeviceTokenService) private readonly tokens: DeviceTokenService,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock,
    @Inject(DEVICES_CONFIG) private readonly config: DevicesConfig,
    @Inject(DeviceSourceRegistry) private readonly sources: DeviceSourceRegistry,
    @Inject(DeviceRate) private readonly rate: DeviceRate,
  ) {}

  onModuleInit(): void {
    this.sources.register(this);
  }

  /** A token for a live key and the address of an active PC of its branch. Nothing is stored. */
  async issue(input: DeviceTokenRequest): Promise<DeviceTokenResponse> {
    const keyHash = setupKeyHash(input.setupKey);
    const found = await this.share.run(() =>
      this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
        // As a hello: the PC lock of the key's branch, then the key again, so that a revoke, a
        // block or a removal committed meanwhile is seen.
        const first = await repo.findLiveKey(tx, keyHash);
        if (first === undefined) throw keyInvalid();
        await shareBranchPcs(tx, first.branchId);
        const key = await repo.findLiveKey(tx, keyHash);
        if (key === undefined) throw keyInvalid();
        if (compareClientVersions(input.clientVersion, this.config.minClientVersion) < 0) {
          throw new ProblemException(403, 'client_too_old');
        }
        const device = await repo.findDevice(tx, input.macAddress, false);
        // A PC of another branch is answered as an unknown one, whatever its status.
        if (device === undefined || device.branchId !== key.branchId) throw unknown();
        if (device.status !== 'active') throw statusProblem(device.status);
        const seat = await repo.findSeat(tx, device.id);
        if (seat === undefined) throw unknown();
        // Returned, not thrown: the flag has to be committed.
        const second = this.live.isAnotherBoot(device.id, input.bootId);
        if (second) await repo.flagDuplicate(tx, device.id);
        return { key, device, seat, second };
      }),
    );
    if (found.second) throw duplicate();
    const { key, device, seat } = found;
    const ttl = DEVICE_PROTOCOL.deviceTokenMaxSeconds;
    const signed = this.tokens.sign(
      { deviceId: device.id, branchId: key.branchId, setupKeyId: key.id, bootId: input.bootId },
      ttl,
      this.clock(),
    );
    return {
      accessToken: signed.token,
      accessTokenExpiresAt: signed.expiresAt.toISOString(),
      expiresInSeconds: ttl,
      device: {
        deviceId: device.id,
        branchId: key.branchId,
        stationId: seat.stationId,
        stationNumber: seat.number,
        stationName: seat.name,
      },
    };
  }

  /** The guard's question for every device request: the token, then the rows as they are now. */
  async deviceOf(request: Request): Promise<DeviceCaller | undefined> {
    const match = /^Bearer ([A-Za-z0-9._-]{1,4096})$/.exec(request.headers.authorization ?? '');
    const claims =
      match?.[1] === undefined ? undefined : this.tokens.verify(match[1], this.clock());
    if (claims === undefined) return undefined;
    // Before the database: every device route passes here.
    if (!this.rate.take(claims.deviceId)) {
      throw new RateLimitedError(Math.max(1, Math.ceil(1 / this.config.deviceRequestsPerSecond)));
    }
    const row = await this.share.run(() =>
      this.database.withTransaction({ isolation: 'read committed', readOnly: true }, (tx) =>
        repo.findTokenDevice(tx, claims.deviceId, claims.setupKeyId),
      ),
    );
    if (row === undefined) return undefined;
    if (!row.keyLive) throw keyInvalid();
    if (row.branchId !== claims.branchId) throw unknown();
    if (row.status !== 'active') throw statusProblem(row.status);
    if (row.stationId === null) throw unknown();
    if (this.live.isAnotherBoot(claims.deviceId, claims.bootId)) {
      await this.share.run(() =>
        this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
          repo.flagDuplicate(tx, claims.deviceId),
        ),
      );
      throw duplicate();
    }
    return {
      ...claims,
      stationId: row.stationId,
      stationNumber: row.number as number,
      stationName: row.name as string,
    };
  }
}
