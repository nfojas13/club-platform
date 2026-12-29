import { Inject, Injectable } from '@nestjs/common';
import type { DeviceHelloRequest, DeviceIdentity, ServerProof } from '@club/contracts';
import { chooseStationNumber, compareClientVersions, newStationName } from '@club/domain';
import { ProblemException } from '../../common/errors/problem.js';
import { uuidv7 } from '../../common/uuid7.js';
import {
  deviceRepository as repo,
  type DeviceRow,
  type LiveKey,
} from '../../db/device-repository.js';
import {
  ConnectionShareBusyError,
  Database,
  DatabaseQueryError,
  shareBranchPcs,
  type Transaction,
} from '../../db/index.js';
import { AuditService } from '../audit/index.js';
import { RateLimitedError, auditContextForDevice } from '../auth/index.js';
import { DEVICES_CONFIG } from './devices.tokens.js';
import type { DevicesConfig } from './devices.config.js';
import { serverProof, setupKeyHash } from './setup-key.js';

/**
 * PCs hold at most this many database connections together, and the rest wait in memory: a whole
 * club booting at once cannot use up the pool that staff need. How many wait, and how long, is
 * bounded too (the settings).
 */
const PC_CONNECTIONS = 4;
/** When a PC that was turned away for being too many at once may ask again. */
const BUSY_RETRY_SECONDS = 2;

const keyInvalid = (): ProblemException => new ProblemException(401, 'setup_key_invalid');
const refused = (code: string): ProblemException => new ProblemException(403, code);

export type HelloInput = DeviceHelloRequest & { readonly ipAddress: string | null };

/** Proof of the setup key and hello (P2-06, ADR 0023 and 0027). Both are public. */
@Injectable()
export class DeviceAddingService {
  readonly #share: <T>(waitMs: number, work: () => Promise<T>) => Promise<T>;

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(DEVICES_CONFIG) private readonly config: DevicesConfig,
  ) {
    this.#share = database.connectionShare(PC_CONNECTIONS, config.maxWaiting);
  }

  /**
   * Runs PC work in the share. Too many waiting, a wait that took too long and a lock held too long
   * are 429 with Retry-After: the PC tries again, and takes it for a busy server, not a false one.
   */
  async #inShare<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await this.#share(this.config.waitMs, work);
    } catch (err) {
      if (
        err instanceof ConnectionShareBusyError ||
        (err instanceof DatabaseQueryError && err.code === '55P03')
      ) {
        throw new RateLimitedError(BUSY_RETRY_SECONDS);
      }
      throw err;
    }
  }

  async proof(keyId: string, nonce: string): Promise<ServerProof> {
    const keyHash = await this.#inShare(() =>
      this.database.withTransaction({ isolation: 'read committed', readOnly: true }, (tx) =>
        repo.findLiveKeyHash(tx, keyId),
      ),
    );
    if (keyHash === undefined) throw keyInvalid();
    return { proof: serverProof(keyHash, keyId, nonce) };
  }

  /** The identity of the PC; an unknown or allowed-again address is added, once. */
  hello(input: HelloInput): Promise<DeviceIdentity> {
    const keyHash = setupKeyHash(input.setupKey);
    return this.#inShare(() =>
      this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
        // The branch of the key, then its PC lock, then the key again: a revoke or an archive that
        // was committed meanwhile is seen.
        const found = await repo.findLiveKey(tx, keyHash);
        if (found === undefined) throw keyInvalid();
        await shareBranchPcs(tx, found.branchId);
        const key = await repo.findLiveKey(tx, keyHash);
        if (key === undefined) throw keyInvalid();
        if (compareClientVersions(input.clientVersion, this.config.minClientVersion) < 0) {
          throw refused('client_too_old');
        }
        return this.#identify(tx, key, input);
      }),
    );
  }

  async #identify(tx: Transaction, key: LiveKey, input: HelloInput): Promise<DeviceIdentity> {
    const report = {
      computerName: input.computerName ?? null,
      ipAddress: input.ipAddress,
      clientVersion: input.clientVersion,
    };
    // A known PC locks only its own row.
    if ((await repo.findDevice(tx, input.macAddress, false)) !== undefined) {
      const device = await repo.findDevice(tx, input.macAddress, true);
      const known = device && (await this.#known(tx, key, device));
      if (known !== undefined) {
        await repo.reportSeen(tx, known.deviceId, report);
        return known;
      }
    }

    // It has to be added. Adding is one at a time per branch; look again under that lock.
    await repo.lockAdding(tx, key.branchId);
    let device = await repo.findDevice(tx, input.macAddress, true);
    if (device === undefined) {
      await this.#checkLimit(tx, key.branchId);
      const id = uuidv7(Date.now());
      const inserted = await repo.insertDevice(tx, {
        id,
        branchId: key.branchId,
        mac: input.macAddress,
        ...report,
      });
      if (inserted !== undefined) return this.#seat(tx, key, id, input);
      // A hello with a key of another branch added the same address a moment ago.
      device = await repo.findDevice(tx, input.macAddress, true);
      if (device === undefined) throw new Error('The device is neither new nor known');
    }
    const known = await this.#known(tx, key, device);
    if (known !== undefined) {
      await repo.reportSeen(tx, known.deviceId, report);
      return known;
    }
    await this.#checkLimit(tx, key.branchId);
    await repo.addAgain(tx, device.id, key.branchId, report);
    return this.#seat(tx, key, device.id, input);
  }

  /**
   * The identity of a PC that has a seat, a refusal, or undefined when it is to be added again
   * (staff allowed a removed PC). Nothing about a PC of another branch is returned.
   */
  async #known(
    tx: Transaction,
    key: LiveKey,
    device: DeviceRow,
  ): Promise<DeviceIdentity | undefined> {
    if (device.status === 'blocked') throw refused('device_blocked');
    if (device.status === 'removed') throw refused('device_removed');
    const seat = await repo.findSeat(tx, device.id);
    if (seat === undefined) return undefined;
    if (device.branchId !== key.branchId) throw refused('device_other_branch');
    return {
      deviceId: device.id,
      branchId: device.branchId,
      stationId: seat.stationId,
      stationNumber: seat.number,
      stationName: seat.name,
    };
  }

  /**
   * The two limits of adding: how many active PCs a branch holds, and how many it takes in a window.
   * Under the adding lock, and before the device row is written, so that the new one is not counted.
   */
  async #checkLimit(tx: Transaction, branchId: string): Promise<void> {
    if ((await repo.activeSeated(tx, branchId)) >= this.config.maxActivePerBranch) {
      throw new ProblemException(409, 'device_limit', 'The branch has as many PCs as it may hold.');
    }
    const recent = await repo.recentlyAdded(tx, branchId, this.config.newWindowSeconds);
    if (recent.count >= this.config.maxNewPerBranch) {
      throw new RateLimitedError(recent.retryAfterSeconds);
    }
  }

  /** A new seat for the device, in the same transaction, with the audit entry. */
  async #seat(
    tx: Transaction,
    key: LiveKey,
    deviceId: string,
    input: HelloInput,
  ): Promise<DeviceIdentity> {
    const hostGroupId = await repo.defaultHostGroup(tx, key.branchId);
    const taken = await repo.takenNumbers(tx, key.branchId);
    const stationId = uuidv7(Date.now());
    let number: number;
    let name: string;
    for (;;) {
      const free = chooseStationNumber(input.computerName, taken);
      if (free === undefined) {
        throw new ProblemException(409, 'conflict', 'Every station number of the branch is taken.');
      }
      number = free;
      name = newStationName(input.computerName, number);
      const row = { id: stationId, branchId: key.branchId, hostGroupId, number, name };
      if (await repo.insertStation(tx, row)) break;
      taken.add(number);
    }
    await repo.insertHost(tx, { stationId, branchId: key.branchId, deviceId });
    await this.audit.record(tx, auditContextForDevice(deviceId), {
      action: 'device.added',
      entity: { type: 'device', id: deviceId },
      branchId: key.branchId,
      changes: {
        macAddress: { new: input.macAddress },
        ...(input.ipAddress === null ? {} : { ipAddress: { new: input.ipAddress } }),
        ...(input.computerName === undefined ? {} : { computerName: { new: input.computerName } }),
        clientVersion: { new: input.clientVersion },
        stationId: { new: stationId },
        stationNumber: { new: number },
        stationName: { new: name },
        setupKeyId: { new: key.keyId },
      },
    });
    return {
      deviceId,
      branchId: key.branchId,
      stationId,
      stationNumber: number,
      stationName: name,
    };
  }
}
