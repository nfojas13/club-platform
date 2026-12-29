import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { PermissionKey } from '@club/contracts';
import { isListableTimeZone, listedTimeZones, type BranchScope } from '@club/domain';
import { BranchResolverRegistry, PermissionService } from '../../auth/permissions/index.js';
import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';
import {
  Database,
  DatabaseQueryError,
  IdempotencyHasher,
  IdempotencyService,
  idempotencyScope,
  lockBranchPcs,
  type Transaction,
} from '../../db/index.js';
import { operatorAdminRepository } from '../../db/operator-admin-repository.js';
import {
  organizationRepository as repo,
  type BranchRecord,
  type OrganizationRecord,
} from '../../db/organization-repository.js';
import { OutboxPublisher } from '../../outbox/index.js';
import { AuditService } from '../audit/index.js';
import {
  DEFAULT_LIMIT,
  beginManagement,
  decodeCursor,
  encodeCursor,
  idCursor,
  type Actor,
  type CallerRef,
} from '../operators/index.js';
import { SessionService } from '../sessions/index.js';
import { BranchUsageRegistry } from './branch-usage.js';
import { ORGANIZATION_AUDIT_ACTIONS } from './organization.audit.js';

/** How long the list of `GET /time-zones` is kept: it changes only with a database upgrade. */
export const TIME_ZONE_LIST_TTL_MS = 6 * 60 * 60 * 1000;
const MANAGE_ORGANIZATION: PermissionKey = 'organization.manage';
const MANAGE_BRANCHES: PermissionKey = 'branches.manage';
const BRANCHES = '/api/v1/branches';

/** The organization as the API answers it: with what this caller may change (ADR 0021). */
export type OrganizationView = OrganizationRecord & {
  readonly callerAccess: { readonly changeWebIdleSignOut: boolean };
};

const organizationView = (record: OrganizationRecord, isOwner: boolean): OrganizationView => ({
  ...record,
  callerAccess: { changeWebIdleSignOut: isOwner },
});
/** Operator ids per audit row: 40 x 37 characters stays under the 2000 of the field. */
const AUDIT_HOLDER_GROUP = 40;

type Changes = Readonly<Record<string, { readonly old?: unknown; readonly new?: unknown }>>;

const problem = (status: number, code: string, detail: string): ProblemException =>
  new ProblemException(status, code, detail);
const notFound = (): ProblemException => problem(404, ProblemCodes.notFound, 'Not found.');
const staleVersion = (): ProblemException =>
  problem(409, 'stale_version', 'The record was changed by someone else. Reload it and try again.');
const alreadyArchived = (): ProblemException =>
  problem(409, 'branch_already_archived', 'The branch is already archived.');
const codeTaken = (): ProblemException =>
  problem(409, 'branch_code_taken', 'That branch code is already in use.');

function translateError(err: unknown): unknown {
  if (err instanceof DatabaseQueryError) {
    if (err.code === '23505' && err.constraint === 'branches_code_lower_key') return codeTaken();
    if (err.code === '55P03') {
      return problem(409, 'operation_in_progress', 'Another change is in progress. Retry shortly.');
    }
  }
  return err;
}

/**
 * The organization and its branches (P1-19). Every change runs in one READ COMMITTED transaction
 * that starts with `beginManagement` (management lock, caller, session and `auth_version` read
 * again), so version checks and "one active branch remains" cannot be made stale, and an archive
 * never overlaps an assignment write. The audit entry is written in the same transaction.
 */
@Injectable()
export class OrganizationService implements OnModuleInit {
  #timeZones: { readonly at: number; readonly names: Promise<string[]> } | undefined;

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PermissionService) private readonly permissions: PermissionService,
    @Inject(BranchResolverRegistry) private readonly resolvers: BranchResolverRegistry,
    @Inject(BranchUsageRegistry) private readonly usage: BranchUsageRegistry,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(IdempotencyService) private readonly idempotency: IdempotencyService,
    @Inject(IdempotencyHasher) private readonly requestHasher: IdempotencyHasher,
    @Inject(OutboxPublisher) private readonly outbox: OutboxPublisher,
  ) {}

  onModuleInit(): void {
    this.audit.registry.register(...ORGANIZATION_AUDIT_ACTIONS);
    // The `branch` resolver of the guard: the record is its own branch.
    this.resolvers.register('branch', {
      branchOf: async (id) => {
        const branch = await this.read((tx) => repo.findBranch(tx, id));
        return branch && { branchId: branch.id, archived: branch.status === 'archived' };
      },
    });
  }

  // ------------------------------------------------------------------ organization

  async getOrganization(callerIsOwner: boolean): Promise<OrganizationView> {
    return organizationView(await this.read((tx) => this.organizationOf(tx)), callerIsOwner);
  }

  /**
   * The zones a change may choose: those the database and the server both know (ADR 0020).
   * Reading them is slow, so the list is kept for a while; a change checks its zone itself.
   */
  async listTimeZones(): Promise<{ timeZones: string[] }> {
    const now = performance.now();
    let cached = this.#timeZones;
    if (cached === undefined || now - cached.at >= TIME_ZONE_LIST_TTL_MS) {
      const names = this.read((tx) => repo.timeZoneNames(tx)).then(listedTimeZones);
      cached = { at: now, names };
      this.#timeZones = cached;
      // A failed read is not kept: the next request tries again.
      names.catch(() => {
        if (this.#timeZones?.names === names) this.#timeZones = undefined;
      });
    }
    return { timeZones: await cached.names };
  }

  updateOrganization(
    caller: CallerRef,
    body: {
      version: number;
      name?: string | undefined;
      timeZone?: string | undefined;
      defaultLocale?: string | undefined;
      webIdleSignOutMinutes?: number | undefined;
    },
  ): Promise<OrganizationView> {
    return this.write(async (tx) => {
      const actor = await beginManagement(tx, this.permissions, caller, MANAGE_ORGANIZATION);
      const { isOwner } = actor.snapshot;
      // Sending the field at all is for owners, whatever the value (ADR 0021).
      if (body.webIdleSignOutMinutes !== undefined && !isOwner) {
        throw problem(403, 'owner_required', 'Only an owner can change the idle sign-out time.');
      }
      const current = await this.organizationOf(tx);
      if (current.version !== body.version) throw staleVersion();
      const next = {
        name: body.name ?? current.name,
        timeZone: body.timeZone ?? current.timeZone,
        defaultLocale: body.defaultLocale ?? current.defaultLocale,
        webIdleSignOutMinutes: body.webIdleSignOutMinutes ?? current.webIdleSignOutMinutes,
      };
      const changes = Object.fromEntries(
        (['name', 'timeZone', 'defaultLocale', 'webIdleSignOutMinutes'] as const)
          .filter((field) => next[field] !== current[field])
          .map((field) => [field, { old: current[field], new: next[field] }]),
      );
      if (Object.keys(changes).length === 0) return organizationView(current, isOwner);
      if (
        next.timeZone !== current.timeZone &&
        !(isListableTimeZone(next.timeZone) && (await repo.isDatabaseTimeZone(tx, next.timeZone)))
      ) {
        throw new ProblemException(
          400,
          ProblemCodes.validationFailed,
          'One or more fields are not valid.',
          [{ pointer: '/timeZone', code: 'invalid_value' }],
        );
      }
      // Sessions already past the old limit end first, so that a higher one revives none.
      if (next.webIdleSignOutMinutes !== current.webIdleSignOutMinutes) {
        await this.sessions.endIdleSessions(tx);
      }
      await repo.update(tx, next);
      await this.audit.record(tx, actor.audit, {
        action: 'organization.updated',
        entity: { type: 'organization', id: current.id },
        changes,
      });
      return organizationView(await this.organizationOf(tx), isOwner);
    });
  }

  // ------------------------------------------------------------------ branches

  async listBranches(
    scope: BranchScope,
    query: { cursor?: string; limit?: number; status?: string },
  ) {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const afterId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, idCursor).i;
    const rows = await this.read((tx) =>
      repo.listBranches(tx, {
        limit: limit + 1,
        ...(scope.all ? {} : { ids: scope.branchIds }),
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(afterId === undefined ? {} : { afterId }),
      }),
    );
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

  getBranch(id: string): Promise<BranchRecord> {
    return this.read((tx) => this.branchOf(tx, id));
  }

  createBranch(
    caller: CallerRef,
    key: string,
    body: { code: string; name: string },
  ): Promise<BranchRecord> {
    return this.idempotent(
      caller,
      { key, routeTemplate: BRANCHES, body, status: 201 },
      async (tx) => {
        const actor = await beginManagement(tx, this.permissions, caller, MANAGE_BRANCHES);
        if (await repo.branchCodeTaken(tx, body.code)) throw codeTaken();
        const id = await repo.insertBranch(tx, body.code, body.name);
        await this.record(tx, actor, 'branch.created', id, {
          code: { new: body.code },
          name: { new: body.name },
          status: { new: 'active' },
        });
        return this.branchOf(tx, id);
      },
    );
  }

  updateBranch(
    caller: CallerRef,
    id: string,
    body: { version: number; name?: string | undefined },
  ): Promise<BranchRecord> {
    return this.write(async (tx) => {
      const actor = await beginManagement(tx, this.permissions, caller, MANAGE_BRANCHES, id);
      const branch = await this.branchOf(tx, id);
      if (branch.version !== body.version) throw staleVersion();
      if (body.name === undefined || body.name === branch.name) return branch;
      if (branch.status === 'archived') throw alreadyArchived();
      await repo.renameBranch(tx, branch.id, body.name);
      await this.record(tx, actor, 'branch.updated', branch.id, {
        name: { old: branch.name, new: body.name },
      });
      return this.publishUpdated(tx, branch.id);
    });
  }

  /**
   * Archives a branch. Assignments stay and grant nothing from now on, so everyone who has one gets
   * a new `auth_version`, and whoever is left without `mobile.use` loses their mobile sessions, as
   * when an assignment is removed (ADR 0017).
   *
   * Lock order (see `lockManagement`): management lock, caller, the operators assigned to the
   * branch ordered by id, then the branch row.
   */
  archiveBranch(
    caller: CallerRef,
    key: string,
    id: string,
    body: { version: number; reason?: string | undefined },
  ): Promise<BranchRecord> {
    const call = {
      key,
      routeTemplate: `${BRANCHES}/:branchId/archive`,
      params: { branchId: id },
      body,
      status: 200,
    };
    return this.idempotent(caller, call, async (tx) => {
      const actor = await beginManagement(tx, this.permissions, caller, MANAGE_BRANCHES);
      const branch = await this.branchOf(tx, id);
      if (branch.version !== body.version) throw staleVersion();
      if (branch.status === 'archived') {
        throw alreadyArchived();
      }
      const holders = await operatorAdminRepository.operatorIdsOfBranch(tx, branch.id);
      for (const operatorId of holders) await this.permissions.loadTargetGrantsIn(tx, operatorId);
      // Before the branch row: no PC is being added while it is archived (see `lockManagement`).
      await lockBranchPcs(tx, branch.id);
      await repo.lockBranch(tx, branch.id);
      if ((await repo.countActiveBranchesExcept(tx, branch.id)) === 0) {
        throw problem(409, 'last_branch_required', 'The last active branch cannot be archived.');
      }
      if (await this.usage.inUse(tx, branch.id)) {
        throw problem(409, 'branch_in_use', 'The branch has open sessions or shifts.');
      }
      await repo.archiveBranch(tx, branch.id);

      let sessionsRevoked = 0;
      for (const operatorId of holders) {
        await operatorAdminRepository.bumpAuthVersion(tx, operatorId);
        const after = await this.permissions.loadIn(tx, operatorId);
        if (after?.holdsAnywhere('mobile.use') === true) continue;
        const ended = await this.sessions.revokeAllOfOperator(tx, {
          operatorId,
          reason: 'permission_revoked',
          app: 'manager_mobile',
        });
        sessionsRevoked += ended.length;
      }

      // Everyone assigned to the branch lost that access. All of them are recorded, in groups (several
      // rows in this transaction), so that the field stays inside its length limit. The status and
      // the counts are on the first row.
      const rows = Math.max(1, Math.ceil(holders.length / AUDIT_HOLDER_GROUP));
      for (let row = 0; row < rows; row++) {
        const ids = holders.slice(row * AUDIT_HOLDER_GROUP, (row + 1) * AUDIT_HOLDER_GROUP);
        await this.record(
          tx,
          actor,
          'branch.archived',
          branch.id,
          {
            ...(row === 0
              ? {
                  status: { old: 'active', new: 'archived' },
                  holderCount: { new: holders.length },
                  sessionsRevokedCount: { new: sessionsRevoked },
                }
              : {}),
            ...(ids.length === 0 ? {} : { holderIds: { old: ids.join(',') } }),
          },
          body.reason,
        );
      }
      return this.publishUpdated(tx, branch.id);
    });
  }

  // ------------------------------------------------------------------ plumbing

  private async organizationOf(tx: Transaction): Promise<OrganizationRecord> {
    const organization = await repo.find(tx);
    if (organization === undefined) throw notFound();
    return organization;
  }

  private async branchOf(tx: Transaction, id: string): Promise<BranchRecord> {
    const branch = await repo.findBranch(tx, id);
    if (branch === undefined) throw notFound();
    return branch;
  }

  /** Tells the sockets, in the same transaction, and returns the branch as it is now. */
  private async publishUpdated(tx: Transaction, id: string): Promise<BranchRecord> {
    const branch = await this.branchOf(tx, id);
    await this.outbox.publish(tx, {
      type: 'branch.updated',
      aggregateType: 'branch',
      aggregateId: branch.id,
      payload: { branchId: branch.id, version: branch.version },
    });
    return branch;
  }

  private record(
    tx: Transaction,
    actor: Actor,
    action: string,
    branchId: string,
    changes: Changes,
    reason?: string,
  ) {
    return this.audit.record(tx, actor.audit, {
      action,
      entity: { type: 'branch', id: branchId },
      branchId,
      changes,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  /**
   * Once per (caller, key). The branch as the operation left it is stored, so a replay gets the
   * first response, whatever has happened to the branch since.
   */
  private async idempotent(
    caller: CallerRef,
    call: {
      key: string;
      routeTemplate: string;
      params?: Readonly<Record<string, string>>;
      body: unknown;
      status: number;
    },
    operation: (tx: Transaction) => Promise<BranchRecord>,
  ): Promise<BranchRecord> {
    const scope = idempotencyScope({
      actor: { type: 'operator', id: caller.operatorId },
      method: 'POST',
      routeTemplate: call.routeTemplate,
      ...(call.params === undefined ? {} : { params: call.params }),
    });
    const requestHash = this.requestHasher.hash({ scope, body: call.body });
    try {
      const outcome = await this.idempotency.run(
        { scope, key: call.key, requestHash },
        async (tx) => ({
          status: call.status,
          body: { ...(await operation(tx)) },
          userText: ['name'],
        }),
      );
      return outcome.body as unknown as BranchRecord;
    } catch (err) {
      throw translateError(err);
    }
  }

  private read<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.database.withTransaction({ isolation: 'read committed', readOnly: true }, work);
  }

  private async write<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    try {
      return await this.database.withTransaction({ isolation: 'read committed' }, work);
    } catch (err) {
      throw translateError(err);
    }
  }
}
