import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { Device, DeviceList, DeviceStatus } from '@club/contracts';
import { BranchResolverRegistry, PermissionService } from '../../auth/permissions/index.js';
import { ProblemException, notFound } from '../../common/errors/problem.js';
import { uuidv7 } from '../../common/uuid7.js';
import { deviceRepository as repo, type DeviceRecord } from '../../db/device-repository.js';
import {
  Database,
  IdempotencyHasher,
  IdempotencyService,
  idempotencyScope,
  lockBranchPcs,
  type Transaction,
} from '../../db/index.js';
import { AuditService, type FieldChange } from '../audit/index.js';
import {
  DEFAULT_LIMIT,
  beginManagement,
  decodeCursor,
  encodeCursor,
  idCursor,
  type Actor,
  type CallerRef,
} from '../operators/index.js';
import type { DevicesConfig } from './devices.config.js';
import { DEVICES_CONFIG } from './devices.tokens.js';

const MANAGE = 'devices.manage';
const ROUTE = '/api/v1/branches/:branchId/devices/:deviceId';

const conflict = (code: string, detail: string): ProblemException =>
  new ProblemException(409, code, detail);

const view = (row: DeviceRecord): Device => ({
  id: row.id,
  branchId: row.branchId,
  macAddress: row.macAddress,
  status: row.status,
  ...(row.stationId === null
    ? {}
    : {
        stationId: row.stationId,
        stationNumber: row.stationNumber as number,
        stationName: row.stationName as string,
      }),
  ...(row.computerName === null ? {} : { computerName: row.computerName }),
  ...(row.ipAddress === null ? {} : { ipAddress: row.ipAddress }),
  ...(row.clientVersion === null ? {} : { clientVersion: row.clientVersion }),
  duplicate: row.duplicate,
  addedAt: row.addedAt,
  ...(row.lastSeenAt === null ? {} : { lastSeenAt: row.lastSeenAt }),
  version: row.version,
});

/**
 * Staff's view of the PCs of a branch, and block, allow again, remove and replace (P2-35). Each
 * change takes, in this order (see `lockManagement`): the management lock, the caller again, the PC
 * lock of the branch exclusively (so no hello or token request of the branch is in flight, and new
 * ones wait), the device rows and then the station rows. It is audited in the same transaction.
 *
 * Whatever later starts a session must lock the station row (FOR SHARE or stronger: the key share
 * lock of the foreign key alone does not wait) and check the device under it.
 */
@Injectable()
export class DevicesAdminService implements OnModuleInit {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PermissionService) private readonly permissions: PermissionService,
    @Inject(BranchResolverRegistry) private readonly resolvers: BranchResolverRegistry,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(IdempotencyService) private readonly idempotency: IdempotencyService,
    @Inject(IdempotencyHasher) private readonly requestHasher: IdempotencyHasher,
    @Inject(DEVICES_CONFIG) private readonly config: DevicesConfig,
  ) {}

  onModuleInit(): void {
    this.resolvers.register('device', {
      branchOf: async (id) => {
        const branchId = await this.read((tx) => repo.branchOfDevice(tx, id));
        return branchId === undefined ? undefined : { branchId };
      },
    });
  }

  async list(
    branchId: string,
    query: { cursor?: string; limit?: number; status?: DeviceStatus },
  ): Promise<DeviceList> {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const afterId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, idCursor).i;
    const rows = await this.read((tx) =>
      repo.listDevices(tx, branchId, {
        limit: limit + 1,
        ...(afterId === undefined ? {} : { afterId }),
        ...(query.status === undefined ? {} : { status: query.status }),
      }),
    );
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return {
      items: items.map(view),
      page:
        rows.length > limit && last !== undefined
          ? { nextCursor: encodeCursor({ i: last.id }) }
          : {},
    };
  }

  /** The seat stays on the map; its session ends. */
  block(caller: CallerRef, key: string, branchId: string, id: string, body: { version: number }) {
    return this.change(caller, key, branchId, id, 'block', body, async (tx, actor, device) => {
      if (device.status === 'blocked') return;
      if (device.status === 'removed') {
        throw conflict('device_removed', 'The PC is removed.');
      }
      const ended = await this.endSession(tx, device.stationId, 'pc_blocked');
      await repo.setStatus(tx, device.id, 'blocked');
      await this.record(tx, actor, 'device.blocked', device, {
        status: { old: device.status, new: 'blocked' },
        ...ended,
      });
    });
  }

  /** A blocked PC is active again on its seat; a removed one is added at its next hello. */
  allow(caller: CallerRef, key: string, branchId: string, id: string, body: { version: number }) {
    return this.change(caller, key, branchId, id, 'allow', body, async (tx, actor, device) => {
      if (device.status === 'active') return;
      // A blocked PC has its seat and counts again from now on.
      if (
        device.stationId !== null &&
        (await repo.activeSeated(tx, branchId)) >= this.config.maxActivePerBranch
      ) {
        throw conflict('device_limit', 'The branch has as many PCs as it may hold.');
      }
      await repo.setStatus(tx, device.id, 'active');
      await this.record(tx, actor, 'device.allowed', device, {
        status: { old: device.status, new: 'active' },
      });
    });
  }

  /** Ends the session, takes the PC off its seat and retires the seat. */
  remove(caller: CallerRef, key: string, branchId: string, id: string, body: { version: number }) {
    return this.change(caller, key, branchId, id, 'remove', body, async (tx, actor, device) => {
      if (device.status === 'removed') return;
      // Before the seat is retired: the session's event keeps the host group of this moment.
      const ended = await this.endSession(tx, device.stationId, 'pc_removed');
      if (device.stationId !== null) {
        await repo.deleteHost(tx, device.id);
        await repo.retireStation(tx, device.stationId);
      }
      await repo.setStatus(tx, device.id, 'removed');
      await this.record(tx, actor, 'device.removed', device, {
        status: { old: device.status, new: 'removed' },
        ...(device.stationId === null ? {} : { stationId: { old: device.stationId } }),
        ...ended,
      });
    });
  }

  /**
   * The newly added PC in the path takes over an existing seat. The address that seat had is
   * removed and the seat the new PC was added with is retired.
   */
  replace(
    caller: CallerRef,
    key: string,
    branchId: string,
    id: string,
    body: { version: number; stationId: string },
  ) {
    return this.change(caller, key, branchId, id, 'replace', body, async (tx, actor, device) => {
      if (device.status !== 'active') {
        throw conflict(`device_${device.status}`, 'Only an active PC can take over a seat.');
      }
      const from = device.stationId;
      if (from === null) throw conflict('station_has_no_pc', 'The PC has no seat yet.');
      const target = body.stationId.toLowerCase();
      const oldId = await repo.deviceOfStation(tx, branchId, target);
      const old = oldId === undefined ? undefined : await repo.lockDevice(tx, oldId);
      const seats = await repo.lockStations(tx, branchId, [from, target]);
      const seat = seats.find((s) => s.id === target);
      // The same answer for a seat of another branch as for none at all.
      if (seat === undefined || seat.kind !== 'host' || target === from) {
        throw new ProblemException(400, 'validation_failed', 'One or more fields are not valid.', [
          { pointer: '/stationId', code: 'invalid_value' },
        ]);
      }
      if (seat.retired) throw conflict('station_retired', 'The seat is retired.');
      if (await repo.hasOpenSession(tx, [from, target])) {
        throw conflict('station_in_use', 'A seat has a session. End it first.');
      }
      await repo.deleteHost(tx, device.id);
      if (old !== undefined) {
        await repo.deleteHost(tx, old.id);
        await repo.setStatus(tx, old.id, 'removed');
        await this.record(tx, actor, 'device.removed', old, {
          status: { old: old.status, new: 'removed' },
          stationId: { old: target },
        });
      }
      await repo.insertHost(tx, { stationId: target, branchId, deviceId: device.id });
      await repo.retireStation(tx, from);
      await repo.bumpVersion(tx, device.id);
      await this.record(tx, actor, 'device.replaced', device, {
        stationId: { old: from, new: target },
        retiredStationId: { new: from },
        ...(old === undefined
          ? {}
          : {
              replacedDeviceId: { new: old.id },
              replacedMacAddress: { new: old.macAddress },
            }),
      });
    });
  }

  // ------------------------------------------------------------------ plumbing

  /**
   * Once per (caller, key). The answer, on a replay too, is the PC as it is now, so that it never
   * hands out a stale `version`.
   */
  private async change(
    caller: CallerRef,
    idempotencyKey: string,
    branchId: string,
    id: string,
    action: 'block' | 'allow' | 'remove' | 'replace',
    body: { version: number },
    apply: (tx: Transaction, actor: Actor, device: DeviceRecord) => Promise<void>,
  ): Promise<Device> {
    const scope = idempotencyScope({
      actor: { type: 'operator', id: caller.operatorId },
      method: 'POST',
      routeTemplate: `${ROUTE}/${action}`,
      params: { branchId, deviceId: id },
    });
    const requestHash = this.requestHasher.hash({ scope, body });
    await this.idempotency.run({ scope, key: idempotencyKey, requestHash }, async (tx) => {
      const actor = await beginManagement(tx, this.permissions, caller, MANAGE, branchId);
      await lockBranchPcs(tx, branchId);
      const device = await repo.lockDevice(tx, id);
      if (device === undefined || device.branchId !== branchId) throw notFound();
      if (device.version !== body.version) {
        throw conflict(
          'stale_version',
          'The record was changed by someone else. Reload it and try again.',
        );
      }
      await apply(tx, actor, device);
      return { status: 200, body: { deviceId: device.id } };
    });
    const row = await this.read((tx) => repo.findRecord(tx, id));
    if (row === undefined || row.branchId !== branchId) throw notFound();
    return view(row);
  }

  private async endSession(
    tx: Transaction,
    stationId: string | null,
    reason: 'pc_blocked' | 'pc_removed',
  ): Promise<Record<string, FieldChange>> {
    if (stationId === null) return {};
    await repo.lockStations(tx, undefined, [stationId]);
    const [sessionId] = await repo.endStationSessions(tx, stationId, reason, () =>
      uuidv7(Date.now()),
    );
    return sessionId === undefined ? {} : { endedSessionId: { new: sessionId } };
  }

  private async record(
    tx: Transaction,
    actor: Actor,
    action: string,
    device: DeviceRecord,
    changes: Readonly<Record<string, FieldChange>>,
  ): Promise<void> {
    await this.audit.record(tx, actor.audit, {
      action,
      entity: { type: 'device', id: device.id },
      branchId: device.branchId,
      changes: { macAddress: { new: device.macAddress }, ...changes },
    });
  }

  private read<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.database.withTransaction({ isolation: 'read committed', readOnly: true }, work);
  }
}
