import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { CreatedSetupCode, SetupCode, SetupCodeList } from '@club/contracts';
import { BranchResolverRegistry, PermissionService } from '../../auth/permissions/index.js';
import { ProblemException, notFound } from '../../common/errors/problem.js';
import { uuidv7 } from '../../common/uuid7.js';
import { deviceRepository as repo, type SetupKeyRow } from '../../db/device-repository.js';
import {
  Database,
  IdempotencyHasher,
  IdempotencyService,
  idempotencyScope,
  lockBranchPcs,
} from '../../db/index.js';
import { AuditService } from '../audit/index.js';
import {
  DEFAULT_LIMIT,
  beginManagement,
  decodeCursor,
  encodeCursor,
  idCursor,
  type CallerRef,
} from '../operators/index.js';
import type { DevicesConfig } from './devices.config.js';
import { DEVICE_AUDIT_ACTIONS } from './devices.audit.js';
import { DEVICES_CONFIG } from './devices.tokens.js';
import { HostSockets } from './host-sockets.service.js';
import { newSetupKey, setupCodeText } from './setup-key.js';

const MANAGE = 'devices.manage';
/** At most two live codes per branch (contract). */
const SLOTS = [1, 2] as const;

const view = (row: SetupKeyRow): SetupCode => ({
  id: row.id,
  branchId: row.branchId,
  keyId: row.keyId,
  createdAt: row.createdAt,
  ...(row.revokedAt === null ? {} : { revokedAt: row.revokedAt }),
});

/**
 * Setup codes of a branch (P2-06). Every change takes the management lock and reads the caller's
 * permission again (`beginManagement`), and is audited in the same transaction.
 */
@Injectable()
export class SetupCodesService implements OnModuleInit {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PermissionService) private readonly permissions: PermissionService,
    @Inject(BranchResolverRegistry) private readonly resolvers: BranchResolverRegistry,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(IdempotencyService) private readonly idempotency: IdempotencyService,
    @Inject(IdempotencyHasher) private readonly requestHasher: IdempotencyHasher,
    @Inject(DEVICES_CONFIG) private readonly config: DevicesConfig,
    @Inject(HostSockets) private readonly hostSockets: HostSockets,
  ) {}

  onModuleInit(): void {
    this.audit.registry.register(...DEVICE_AUDIT_ACTIONS);
    // The guard reads the branch of a setup code from the database, so that a code of another
    // branch is 404 under this branch's path.
    this.resolvers.register('setup_code', {
      branchOf: async (id) => {
        const branchId = await this.database.withTransaction(
          { isolation: 'read committed', readOnly: true },
          (tx) => repo.branchOfKey(tx, id),
        );
        return branchId === undefined ? undefined : { branchId };
      },
    });
  }

  async list(branchId: string, query: { cursor?: string; limit?: number }): Promise<SetupCodeList> {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const beforeId =
      query.cursor === undefined ? undefined : decodeCursor(query.cursor, idCursor).i;
    const rows = await this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      (tx) =>
        repo.listKeys(tx, branchId, {
          limit: limit + 1,
          ...(beforeId === undefined ? {} : { beforeId }),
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

  /**
   * Makes a key and returns the code, once. Only the hash is stored, and there is no
   * Idempotency-Key, so that the key is never kept anywhere (ADR 0027).
   */
  async create(caller: CallerRef, branchId: string): Promise<CreatedSetupCode> {
    const server = this.config.serverName;
    if (server === undefined) {
      throw new ProblemException(
        503,
        'not_ready',
        'The server name for setup codes is not configured (PC_SERVER_NAME).',
      );
    }
    const { key, keyHash, keyId } = newSetupKey();
    const row = await this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      const actor = await beginManagement(tx, this.permissions, caller, MANAGE, branchId);
      if (!(await repo.isBranchActive(tx, branchId))) {
        throw new ProblemException(409, 'branch_already_archived', 'The branch is archived.');
      }
      const used = await repo.liveSlots(tx, branchId);
      const slot = SLOTS.find((s) => !used.includes(s));
      if (slot === undefined) {
        throw new ProblemException(
          409,
          'setup_key_limit',
          'The branch has two setup codes already. Revoke one first.',
        );
      }
      const id = uuidv7(Date.now());
      await repo.insertKey(tx, { id, branchId, slot, keyHash, keyId });
      await this.audit.record(tx, actor.audit, {
        action: 'setup_code.created',
        entity: { type: 'setup_code', id },
        branchId,
        changes: { keyId: { new: keyId } },
      });
      const made = await repo.findKey(tx, branchId, id);
      if (made === undefined) throw notFound();
      return made;
    });
    return { ...view(row), setupCode: setupCodeText(server, key) };
  }

  /** Once per (caller, key). Revoking a revoked code changes and records nothing. */
  async revoke(
    caller: CallerRef,
    idempotencyKey: string,
    branchId: string,
    id: string,
  ): Promise<SetupCode> {
    const scope = idempotencyScope({
      actor: { type: 'operator', id: caller.operatorId },
      method: 'POST',
      routeTemplate: '/api/v1/branches/:branchId/setup-codes/:setupCodeId/revoke',
      params: { branchId, setupCodeId: id },
    });
    const requestHash = this.requestHasher.hash({ scope, body: {} });
    const outcome = await this.idempotency.run(
      { scope, key: idempotencyKey, requestHash },
      async (tx) => {
        const actor = await beginManagement(tx, this.permissions, caller, MANAGE, branchId);
        const before = await repo.findKey(tx, branchId, id);
        if (before === undefined) throw notFound();
        // Waits for the hellos in flight; the ones after this see the key revoked.
        await lockBranchPcs(tx, branchId);
        const revoked = await repo.revokeKey(tx, id);
        const after = (await repo.findKey(tx, branchId, id)) ?? before;
        if (revoked) {
          await this.audit.record(tx, actor.audit, {
            action: 'setup_code.revoked',
            entity: { type: 'setup_code', id },
            branchId,
            changes: { keyId: { old: after.keyId }, revokedAt: { new: after.revokedAt } },
          });
        }
        return { status: 200, body: { ...view(after) } };
      },
    );
    // Committed (or a repeat of one that was): the PCs on this key leave now.
    this.hostSockets.closeSetupKey(id);
    return outcome.body as unknown as SetupCode;
  }
}
