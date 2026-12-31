import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { PermissionKey } from '@club/contracts';
import { BranchResolverRegistry, PermissionService } from '../../auth/permissions/index.js';
import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';
import { uuidv7 } from '../../common/uuid7.js';
import {
  Database,
  DatabaseQueryError,
  IdempotencyHasher,
  IdempotencyService,
  idempotencyScope,
  type JsonValue,
  type Transaction,
} from '../../db/index.js';
import { deviceRepository } from '../../db/device-repository.js';
import {
  placesRepository as repo,
  type HostGroupRow,
  type LayoutItemRow,
  type LayoutRow,
  type PlaceKind,
  type StationRow,
} from '../../db/places-repository.js';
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
import { PLACE_AUDIT_ACTIONS } from './places.audit.js';

const MANAGE: PermissionKey = 'hosts.manage';
/** Also needed to set a seat so that its PC opens. */
const OPENS_A_PC: PermissionKey = 'devices.manage';
const BRANCH_ROUTE = '/api/v1/branches/:branchId';

export interface PageQuery {
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
}

export type StationView = Omit<StationRow, 'hostGroupId' | 'trialReleaseMinutes' | 'deviceId'> & {
  readonly hostGroupId?: string;
  readonly trialReleaseMinutes?: number;
  readonly deviceId?: string;
};
export type LayoutView = LayoutRow & { readonly items: LayoutItemRow[] };

export interface StationChange {
  readonly version: number;
  readonly number?: number | undefined;
  readonly name?: string | undefined;
  readonly hostGroupId?: string | null | undefined;
  readonly lockMode?: StationRow['lockMode'] | undefined;
  readonly trialReleaseMinutes?: number | null | undefined;
}

const problem = (status: number, code: string, detail: string): ProblemException =>
  new ProblemException(status, code, detail);
const invalidField = (pointer: string, code: string): ProblemException =>
  new ProblemException(400, ProblemCodes.validationFailed, 'One or more fields are not valid.', [
    { pointer, code },
  ]);
const notFound = () => problem(404, ProblemCodes.notFound, 'Not found.');
const staleVersion = () =>
  problem(409, 'stale_version', 'The record was changed by someone else. Reload it and try again.');
const retiredStation = () => problem(409, 'station_retired', 'The station was removed.');
const groupInUse = () =>
  problem(409, 'host_group_in_use', 'The group has stations or is the group for new PCs.');

/** Unique indexes of migration 0012 and the answer each one stands for. */
const TAKEN: Readonly<Record<string, readonly [code: string, detail: string]>> = {
  host_groups_branch_name_key: ['host_group_name_taken', 'That group name is already in use.'],
  stations_branch_number_key: ['station_number_taken', 'That station number is already in use.'],
  layouts_branch_name_key: ['layout_name_taken', 'That layout name is already in use.'],
};

function translate(err: unknown): unknown {
  if (err instanceof DatabaseQueryError) {
    const taken = err.code === '23505' ? TAKEN[err.constraint ?? ''] : undefined;
    if (taken !== undefined) return problem(409, ...taken);
    if (err.code === '23514' && /_name(_hygiene2?)?_check$/.test(err.constraint ?? '')) {
      return invalidField('/name', 'invalid_value');
    }
    if (err.code === '55P03') {
      return problem(409, 'operation_in_progress', 'Another change is in progress. Retry shortly.');
    }
  }
  return err;
}

export const stationView = (row: StationRow): StationView => {
  const { hostGroupId, trialReleaseMinutes, deviceId, ...rest } = row;
  return {
    ...rest,
    ...(hostGroupId === null ? {} : { hostGroupId }),
    ...(trialReleaseMinutes === null ? {} : { trialReleaseMinutes }),
    ...(deviceId === null ? {} : { deviceId }),
  };
};

/** Only the values a seat has: an absent one is left out of the audit entry. */
const change = (before: unknown, after: unknown): FieldChange => ({
  ...(before === null ? {} : { old: before }),
  ...(after === null ? {} : { new: after }),
});

const itemsKey = (items: readonly LayoutItemRow[]): string =>
  items
    .map((i) => `${i.stationId}:${i.x}:${i.y}:${i.rotation}`)
    .sort()
    .join(',');

/**
 * Host groups, stations and layouts of a branch (P2-07). Every change takes the management lock,
 * reads the caller's permissions again, and writes its audit entry in the same transaction. An
 * archived branch takes no changes. A station is never deleted, only retired.
 */
@Injectable()
export class PlacesService implements OnModuleInit {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PermissionService) private readonly permissions: PermissionService,
    @Inject(BranchResolverRegistry) private readonly resolvers: BranchResolverRegistry,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(IdempotencyService) private readonly idempotency: IdempotencyService,
    @Inject(IdempotencyHasher) private readonly requestHasher: IdempotencyHasher,
  ) {}

  onModuleInit(): void {
    this.audit.registry.register(...PLACE_AUDIT_ACTIONS);
    // The guard reads the branch of a record from the database: another branch's record is 404.
    for (const kind of ['host_group', 'station', 'layout'] satisfies PlaceKind[]) {
      this.resolvers.register(kind, {
        branchOf: (id) => this.read((tx) => repo.branchOf(tx, kind, id)),
      });
    }
  }

  // ------------------------------------------------------------------ host groups

  listGroups(branchId: string, query: PageQuery) {
    return this.read((tx) => this.page(query, (page) => repo.listGroups(tx, branchId, page)));
  }

  createGroup(
    caller: CallerRef,
    key: string,
    branchId: string,
    body: { name: string },
  ): Promise<HostGroupRow> {
    return this.create(caller, key, branchId, 'host-groups', body, async (tx, actor) => {
      const id = uuidv7(Date.now());
      await repo.insertGroup(tx, { id, branchId, name: body.name });
      await this.record(tx, actor, 'host_group.created', 'host_group', id, branchId, {
        name: { new: body.name },
      });
      return (await repo.findGroup(tx, branchId, id)) as HostGroupRow;
    });
  }

  updateGroup(
    caller: CallerRef,
    branchId: string,
    id: string,
    body: { version: number; name: string },
  ): Promise<HostGroupRow> {
    return this.write(caller, branchId, async (tx, actor) => {
      const group = await repo.findGroup(tx, branchId, id, true);
      if (group === undefined) throw notFound();
      if (group.version !== body.version) throw staleVersion();
      if (group.name === body.name) return group;
      await repo.renameGroup(tx, id, body.name);
      await this.record(tx, actor, 'host_group.updated', 'host_group', id, branchId, {
        name: { old: group.name, new: body.name },
      });
      return (await repo.findGroup(tx, branchId, id)) as HostGroupRow;
    });
  }

  deleteGroup(caller: CallerRef, branchId: string, id: string, version: number): Promise<void> {
    return this.write(caller, branchId, async (tx, actor) => {
      const group = await repo.findGroup(tx, branchId, id, true);
      if (group === undefined) throw notFound();
      if (group.version !== version) throw staleVersion();
      if (await repo.groupInUse(tx, id)) throw groupInUse();
      await repo.deleteGroup(tx, id);
      await this.record(tx, actor, 'host_group.deleted', 'host_group', id, branchId, {
        name: { old: group.name },
      });
    });
  }

  // ------------------------------------------------------------------ stations

  async listStations(
    branchId: string,
    query: PageQuery & { includeRetired?: boolean | undefined },
  ) {
    const includeRetired = query.includeRetired === true;
    const result = await this.read((tx) =>
      this.page(query, (page) => repo.listStations(tx, branchId, { ...page, includeRetired })),
    );
    return { items: result.items.map(stationView), page: result.page };
  }

  updateStation(
    caller: CallerRef,
    branchId: string,
    id: string,
    body: StationChange,
  ): Promise<StationView> {
    const opens = body.lockMode === 'lock_off' || typeof body.trialReleaseMinutes === 'number';
    return this.write(caller, branchId, async (tx, actor) => {
      if (opens && !actor.snapshot.has(OPENS_A_PC, branchId)) {
        throw problem(403, ProblemCodes.forbidden, 'You do not have permission to do this.');
      }
      const station = await this.stationAt(tx, branchId, id, body.version);
      const next = {
        id,
        number: body.number ?? station.number,
        name: body.name ?? station.name,
        hostGroupId: body.hostGroupId === undefined ? station.hostGroupId : body.hostGroupId,
        lockMode: body.lockMode ?? station.lockMode,
        trialReleaseMinutes:
          body.trialReleaseMinutes === undefined
            ? station.trialReleaseMinutes
            : body.trialReleaseMinutes,
      };
      const changed = (
        ['number', 'name', 'hostGroupId', 'lockMode', 'trialReleaseMinutes'] as const
      ).filter((field) => next[field] !== station[field]);
      if (changed.length === 0) return stationView(station);
      if (
        next.hostGroupId !== null &&
        next.hostGroupId !== station.hostGroupId &&
        (await repo.findGroup(tx, branchId, next.hostGroupId)) === undefined
      ) {
        throw invalidField('/hostGroupId', 'invalid_value');
      }
      await repo.updateStation(tx, next);
      await this.record(
        tx,
        actor,
        'station.updated',
        'station',
        id,
        branchId,
        Object.fromEntries(changed.map((f) => [f, change(station[f], next[f])])),
      );
      return stationView((await repo.findStation(tx, branchId, id)) as StationRow);
    });
  }

  retireStation(caller: CallerRef, branchId: string, id: string, version: number): Promise<void> {
    return this.write(caller, branchId, async (tx, actor) => {
      const station = await this.stationAt(tx, branchId, id, version);
      if (station.deviceId !== null) {
        throw problem(409, 'station_has_pc', 'The station has a PC. Remove the PC instead.');
      }
      // The station row is locked, and every session start locks it too.
      if (await deviceRepository.hasOpenSession(tx, [id])) {
        throw problem(409, 'station_in_use', 'The seat has a session. End it first.');
      }
      const layoutsChanged = await repo.retireStation(tx, id);
      await this.record(tx, actor, 'station.retired', 'station', id, branchId, {
        number: { old: station.number },
        name: { old: station.name },
        ...(station.hostGroupId === null ? {} : { hostGroupId: { old: station.hostGroupId } }),
        retired: { old: false, new: true },
        layoutsChangedCount: { new: layoutsChanged },
      });
    });
  }

  // ------------------------------------------------------------------ layouts

  listLayouts(branchId: string, query: PageQuery) {
    // One snapshot, so that each layout's positions belong to the version it is answered with.
    return this.database.withTransaction(
      { isolation: 'repeatable read', readOnly: true },
      async (tx) => {
        const result = await this.page(query, (page) => repo.listLayouts(tx, branchId, page));
        const items: LayoutView[] = [];
        for (const layout of result.items) items.push(await this.withItems(tx, layout));
        return { items, page: result.page };
      },
    );
  }

  createLayout(
    caller: CallerRef,
    key: string,
    branchId: string,
    body: { name: string; items?: LayoutItemRow[] | undefined },
  ): Promise<LayoutView> {
    return this.create(caller, key, branchId, 'layouts', body, async (tx, actor) => {
      const id = uuidv7(Date.now());
      const items = body.items ?? [];
      await this.checkItems(tx, branchId, items);
      await repo.insertLayout(tx, { id, branchId, name: body.name });
      await repo.replaceItems(tx, { id, branchId }, items);
      await this.record(tx, actor, 'layout.created', 'layout', id, branchId, {
        name: { new: body.name },
        itemCount: { new: items.length },
      });
      return this.withItems(tx, (await repo.findLayout(tx, branchId, id)) as LayoutRow);
    });
  }

  updateLayout(
    caller: CallerRef,
    branchId: string,
    id: string,
    body: { version: number; name?: string | undefined; items?: LayoutItemRow[] | undefined },
  ): Promise<LayoutView> {
    return this.write(caller, branchId, async (tx, actor) => {
      const layout = await this.layoutAt(tx, branchId, id, body.version);
      const before = await repo.layoutItems(tx, id);
      const name = body.name ?? layout.name;
      const moved = body.items !== undefined && itemsKey(body.items) !== itemsKey(before);
      if (name === layout.name && !moved) return { ...layout, items: before };
      if (moved) {
        await this.checkItems(tx, branchId, body.items ?? []);
        await repo.replaceItems(tx, layout, body.items ?? []);
      }
      await repo.updateLayout(tx, id, name);
      await this.record(tx, actor, 'layout.updated', 'layout', id, branchId, {
        ...(name === layout.name ? {} : { name: { old: layout.name, new: name } }),
        ...(moved
          ? {
              itemCount: { old: before.length, new: body.items?.length },
              itemsChanged: { new: true },
            }
          : {}),
      });
      return this.withItems(tx, (await repo.findLayout(tx, branchId, id)) as LayoutRow);
    });
  }

  deleteLayout(caller: CallerRef, branchId: string, id: string, version: number): Promise<void> {
    return this.write(caller, branchId, async (tx, actor) => {
      const layout = await this.layoutAt(tx, branchId, id, version);
      const items = await repo.layoutItems(tx, id);
      await repo.deleteLayout(tx, id);
      await this.record(tx, actor, 'layout.deleted', 'layout', id, branchId, {
        name: { old: layout.name },
        itemCount: { old: items.length },
      });
    });
  }

  // ------------------------------------------------------------------ plumbing

  private async stationAt(
    tx: Transaction,
    branchId: string,
    id: string,
    version: number,
  ): Promise<StationRow> {
    const station = await repo.findStation(tx, branchId, id, true);
    if (station === undefined) throw notFound();
    if (station.retired) throw retiredStation();
    if (station.version !== version) throw staleVersion();
    return station;
  }

  private async layoutAt(
    tx: Transaction,
    branchId: string,
    id: string,
    version: number,
  ): Promise<LayoutRow> {
    const layout = await repo.findLayout(tx, branchId, id, true);
    if (layout === undefined) throw notFound();
    if (layout.version !== version) throw staleVersion();
    return layout;
  }

  /** Each seat once, and only seats of this branch that are not retired. */
  private async checkItems(
    tx: Transaction,
    branchId: string,
    items: readonly LayoutItemRow[],
  ): Promise<void> {
    const ids = items.map((item) => item.stationId);
    const shown = await repo.shownStations(tx, branchId, ids);
    const seen = new Set<string>();
    ids.forEach((id, index) => {
      if (seen.has(id) || !shown.has(id)) {
        throw invalidField(`/items/${index}/stationId`, 'invalid_value');
      }
      seen.add(id);
    });
  }

  private async withItems(tx: Transaction, layout: LayoutRow): Promise<LayoutView> {
    return { ...layout, items: await repo.layoutItems(tx, layout.id) };
  }

  private async page<T extends { readonly id: string }>(
    query: PageQuery,
    load: (page: { limit: number; afterId?: string }) => Promise<T[]>,
  ) {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const afterId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, idCursor).i;
    const rows = await load({ limit: limit + 1, ...(afterId === undefined ? {} : { afterId }) });
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return {
      items,
      page:
        rows.length > limit && last !== undefined
          ? { nextCursor: encodeCursor({ i: last.id }) }
          : {},
    };
  }

  /** The start of every change: the caller again, `hosts.manage` in the branch, branch active. */
  private async begin(tx: Transaction, caller: CallerRef, branchId: string): Promise<Actor> {
    const actor = await beginManagement(tx, this.permissions, caller, MANAGE, branchId);
    if (!(await deviceRepository.isBranchActive(tx, branchId))) {
      throw problem(409, 'branch_already_archived', 'The branch is archived.');
    }
    return actor;
  }

  /** Once per (caller, key); a replay gets the first answer. */
  private async create<T extends object>(
    caller: CallerRef,
    key: string,
    branchId: string,
    collection: 'host-groups' | 'layouts',
    body: unknown,
    operation: (tx: Transaction, actor: Actor) => Promise<T & JsonValue>,
  ): Promise<T> {
    const scope = idempotencyScope({
      actor: { type: 'operator', id: caller.operatorId },
      method: 'POST',
      routeTemplate: `${BRANCH_ROUTE}/${collection}`,
      params: { branchId },
    });
    const requestHash = this.requestHasher.hash({ scope, body });
    try {
      const outcome = await this.idempotency.run({ scope, key, requestHash }, async (tx) => ({
        status: 201,
        body: await operation(tx, await this.begin(tx, caller, branchId)),
        userText: ['name'],
      }));
      return outcome.body as unknown as T;
    } catch (err) {
      throw translate(err);
    }
  }

  private async write<T>(
    caller: CallerRef,
    branchId: string,
    work: (tx: Transaction, actor: Actor) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.database.withTransaction({ isolation: 'read committed' }, async (tx) =>
        work(tx, await this.begin(tx, caller, branchId)),
      );
    } catch (err) {
      throw translate(err);
    }
  }

  private read<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.database.withTransaction({ isolation: 'read committed', readOnly: true }, work);
  }

  private async record(
    tx: Transaction,
    actor: Actor,
    action: string,
    entityType: PlaceKind,
    entityId: string,
    branchId: string,
    changes: Readonly<Record<string, FieldChange>>,
  ): Promise<void> {
    await this.audit.record(tx, actor.audit, {
      action,
      entity: { type: entityType, id: entityId },
      branchId,
      changes,
    });
  }
}
