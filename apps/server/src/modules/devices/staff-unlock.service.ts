import { Inject, Injectable } from '@nestjs/common';
import type { DeviceCaller } from '../../auth/permissions/index.js';
import { ProblemException } from '../../common/errors/problem.js';
import type { Logger } from 'pino';
import { LOGGER } from '../../common/tokens.js';
import { authRepository } from '../../db/auth-repository.js';
import { Database, type Transaction } from '../../db/index.js';
import { pcSettingsRepository as repo } from '../../db/pc-settings-repository.js';
import { AuditService } from '../audit/index.js';
import {
  PasswordHasher,
  QueueFullError,
  RateLimitedError,
  ThrottleIdentifiers,
  auditContextForDevice,
  normalizeIp,
} from '../auth/index.js';
import type { DevicesConfig } from './devices.config.js';
import { DEVICES_CONFIG } from './devices.tokens.js';
import { LiveHosts } from './live-hosts.js';
import { PcShare } from './pc-share.js';

interface Limit {
  readonly wait: number;
  readonly scope: 'pc' | 'branch';
}

/** Checks of one branch that may hash at once, so that PCs cannot fill the queue sign-in waits in. */
const BRANCH_IN_FLIGHT = 4;

/**
 * The staff code typed at a PC (P2-08, ADR 0026, 0027). Wrong codes are limited per PC and per
 * branch; while either limit is reached every code, right or wrong, answers 429. The limit is read
 * before hashing (to save the work) and again under the branch's lock in the transaction that
 * records the try, so that parallel guesses learn nothing beyond the limit. Every try that is
 * answered 204, 403 or 409 staff_code_not_set is audited in that transaction. The code is never
 * logged or stored.
 */
@Injectable()
export class StaffUnlockService {
  readonly #devices = new Set<string>();
  readonly #branches = new Map<string, number>();
  /** By PC or branch id: no further limit warning before this time. */
  readonly #warnedUntil = new Map<string, number>();

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PasswordHasher) private readonly hasher: PasswordHasher,
    @Inject(ThrottleIdentifiers) private readonly identifiers: ThrottleIdentifiers,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(LiveHosts) private readonly live: LiveHosts,
    @Inject(PcShare) private readonly share: PcShare,
    @Inject(DEVICES_CONFIG) private readonly config: DevicesConfig,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  async unlock(device: DeviceCaller, staffCode: string, ip: string | undefined): Promise<void> {
    // Another boot id on a live socket was refused by the guard (409 duplicate_device).
    if (!this.live.isLive(device.deviceId, device.bootId)) {
      throw new ProblemException(409, 'station_offline', 'The PC is not connected.');
    }
    const running = this.#branches.get(device.branchId) ?? 0;
    if (this.#devices.has(device.deviceId) || running >= BRANCH_IN_FLIGHT) {
      throw new RateLimitedError(1);
    }
    this.#devices.add(device.deviceId);
    this.#branches.set(device.branchId, running + 1);
    try {
      await this.check(device, staffCode, normalizeIp(ip));
    } finally {
      this.#devices.delete(device.deviceId);
      const left = (this.#branches.get(device.branchId) ?? 1) - 1;
      if (left === 0) this.#branches.delete(device.branchId);
      else this.#branches.set(device.branchId, left);
    }
  }

  private async check(device: DeviceCaller, staffCode: string, ip: string): Promise<void> {
    const identifierHash = this.identifiers.hash('staff_unlock', device.branchId);
    const before = await this.transaction(true, async (tx) => ({
      limit: await this.limit(tx, identifierHash, device.deviceId),
      hash: (await repo.find(tx, device.branchId)).staffCodeHash,
    }));
    if (before.limit !== undefined) throw this.limited(device, before.limit);
    if (before.hash === null) return this.refuseUnset(device, ip);
    let matches: boolean;
    try {
      matches = await this.hasher.verifyFromDevice(before.hash, staffCode);
    } catch (err) {
      if (err instanceof QueueFullError) throw new RateLimitedError(1);
      throw err;
    }
    const limit = await this.transaction(false, async (tx) => {
      await authRepository.lockKey(tx, `staff-unlock:${device.branchId}`);
      const reached = await this.limit(tx, identifierHash, device.deviceId);
      if (reached !== undefined) return reached;
      await repo.recordStaffCodeTry(tx, {
        identifierHash,
        ip,
        deviceId: device.deviceId,
        succeeded: matches,
      });
      await this.record(
        tx,
        device,
        matches ? 'station.staff_unlocked' : 'station.staff_unlock_failed',
      );
      if (!matches) await this.recordTrip(tx, device, identifierHash, ip);
      return undefined;
    });
    if (limit !== undefined) throw this.limited(device, limit);
    this.logger.info(
      { event: matches ? 'staff_unlocked' : 'staff_unlock_failed', deviceId: device.deviceId },
      'staff code tried',
    );
    if (!matches) {
      throw new ProblemException(403, 'invalid_staff_code', 'The code is not correct.');
    }
  }

  /**
   * A try where no code is set: audited, and counted for this PC alone under a name of its own, so
   * that it adds nothing to the branch limit and a looping PC cannot grow the audit log without end.
   */
  private async refuseUnset(device: DeviceCaller, ip: string): Promise<never> {
    const identifierHash = this.identifiers.hash('staff_unlock', `unset:${device.branchId}`);
    const limits = this.config.staffCode;
    const wait = await this.transaction(false, async (tx) => {
      await authRepository.lockKey(tx, `staff-unlock:${device.branchId}`);
      const reached = await repo.staffCodeWait(tx, {
        identifierHash,
        deviceId: device.deviceId,
        max: limits.pcMaxFailures,
        windowSeconds: limits.pcWindowSeconds,
      });
      if (reached !== undefined) return reached;
      await repo.recordStaffCodeTry(tx, {
        identifierHash,
        ip,
        deviceId: device.deviceId,
        succeeded: false,
      });
      await this.record(tx, device, 'station.staff_unlock_failed', 'No staff code is set.');
      return undefined;
    });
    if (wait !== undefined) throw this.limited(device, { wait, scope: 'pc' });
    throw new ProblemException(409, 'staff_code_not_set', 'No staff code is set.');
  }

  /**
   * Audits that the branch limit was reached, at most once per window: a marker row in the tries,
   * under a name of its own, says it was done. The caller holds the branch's lock.
   */
  private async recordTrip(
    tx: Transaction,
    device: DeviceCaller,
    identifierHash: string,
    ip: string,
  ): Promise<void> {
    const { branchMaxFailures: max, branchWindowSeconds: windowSeconds } = this.config.staffCode;
    if ((await repo.staffCodeWait(tx, { identifierHash, max, windowSeconds })) === undefined)
      return;
    const marker = this.identifiers.hash('staff_unlock', `limit:${device.branchId}`);
    const done = await repo.staffCodeWait(tx, { identifierHash: marker, max: 1, windowSeconds });
    if (done !== undefined) return;
    await repo.recordStaffCodeTry(tx, {
      identifierHash: marker,
      ip,
      deviceId: device.deviceId,
      succeeded: false,
    });
    await this.record(tx, device, 'station.staff_unlock_limit_reached');
  }

  /** In the PCs' share of the pool: busy, or a lock held too long, is 429. */
  private transaction<T>(readOnly: boolean, work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.share.run(() =>
      this.database.withTransaction({ isolation: 'read committed', readOnly }, work),
    );
  }

  private async record(
    tx: Transaction,
    device: DeviceCaller,
    action: string,
    reason?: string,
  ): Promise<void> {
    await this.audit.record(tx, auditContextForDevice(device.deviceId), {
      action,
      entity: { type: 'station', id: device.stationId },
      branchId: device.branchId,
      changes: {},
      ...(reason === undefined ? {} : { reason }),
    });
  }

  /** The longer of the two waits, or undefined when neither limit is reached. */
  private async limit(
    tx: Transaction,
    identifierHash: string,
    deviceId: string,
  ): Promise<Limit | undefined> {
    const limits = this.config.staffCode;
    const pc = await repo.staffCodeWait(tx, {
      identifierHash,
      deviceId,
      max: limits.pcMaxFailures,
      windowSeconds: limits.pcWindowSeconds,
    });
    const branch = await repo.staffCodeWait(tx, {
      identifierHash,
      max: limits.branchMaxFailures,
      windowSeconds: limits.branchWindowSeconds,
    });
    if (pc === undefined && branch === undefined) return undefined;
    return { wait: Math.max(pc ?? 0, branch ?? 0), scope: branch === undefined ? 'pc' : 'branch' };
  }

  /** The warning is written once per window for a PC or a branch, not once per refused try. */
  private limited(device: DeviceCaller, { wait, scope }: Limit): RateLimitedError {
    const branch = scope === 'branch';
    const key = branch ? device.branchId : device.deviceId;
    const seconds = branch
      ? this.config.staffCode.branchWindowSeconds
      : this.config.staffCode.pcWindowSeconds;
    const now = performance.now();
    if (now >= (this.#warnedUntil.get(key) ?? 0)) {
      this.#warnedUntil.set(key, now + seconds * 1000);
      this.logger.warn(
        {
          event: 'staff_unlock_limited',
          scope,
          deviceId: device.deviceId,
          branchId: device.branchId,
        },
        'staff code limit reached',
      );
    }
    return new RateLimitedError(wait);
  }
}
