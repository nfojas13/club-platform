import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { PERMISSION_KEYS, type PermissionKey } from '@club/contracts';
import {
  canEditPermissionSet,
  canGrantSet,
  covers,
  holdsOwnerOnlyKey,
  isOrganizationLevel,
  isOwnerOnly,
  type PermissionGrants,
  type PermissionSetCallerAccess,
  type PermissionSetUsage,
} from '@club/domain';
import { PermissionService } from '../../auth/permissions/index.js';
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
import {
  operatorAdminRepository as repo,
  type SetRow,
} from '../../db/operator-admin-repository.js';
import { AuditService } from '../audit/index.js';
import { SessionService } from '../sessions/index.js';
import { setView, withSetAccess, type PermissionSetView } from './caller-access.js';
import { decodeCursor, encodeCursor, idCursor } from './cursor.js';
import { beginManagement, type Actor, type CallerRef } from './management.js';
import { translateError } from './operators.service.js';
import { PERMISSION_SET_AUDIT_ACTIONS } from './permission-sets.audit.js';
import { DEFAULT_LIMIT } from './validation.js';

export type { PermissionSetView };

const MANAGE: PermissionKey = 'permission_sets.manage';
const CATALOGUE: ReadonlySet<string> = new Set(PERMISSION_KEYS);

/** Keys per audit row: 40 keys of at most 48 characters stay under the 2000 of the field. */
export const AUDIT_KEY_GROUP = 40;

const problem = (status: number, code: string, detail: string): ProblemException =>
  new ProblemException(status, code, detail);
const nameTaken = (): ProblemException =>
  problem(409, 'permission_set_name_taken', 'That name is already in use.');
const inUse = (): ProblemException =>
  problem(409, 'permission_set_in_use', 'The permission set is assigned to an operator.');
const cannotGrant = (): ProblemException =>
  problem(403, 'cannot_grant_permission', 'You cannot grant a permission you do not hold.');
const notFound = (): ProblemException => problem(404, ProblemCodes.notFound, 'Not found.');
const invalidField = (pointer: string): ProblemException =>
  new ProblemException(400, ProblemCodes.validationFailed, 'One or more fields are not valid.', [
    { pointer, code: 'invalid_value' },
  ]);

/** Every key held for all branches. */
const holdsAll = (grants: PermissionGrants, keys: readonly string[]): boolean =>
  canGrantSet(grants, { systemKey: null, keys }, null);

/** The constraints of the database, should the checks above ever miss one. */
function translateSetError(err: unknown): unknown {
  if (err instanceof DatabaseQueryError) {
    if (err.code === '23505' && err.constraint === 'permission_sets_name_lower_key') {
      return nameTaken();
    }
    if (err.code === '23514' && err.constraint?.startsWith('permission_sets_name') === true) {
      return invalidField('/name');
    }
    if (
      err.code === '23503' &&
      err.constraint?.startsWith('operator_assignments_permission_set') === true
    ) {
      return inUse();
    }
  }
  return translateError(err);
}

interface Change {
  readonly name?: { readonly old?: string; readonly new?: string };
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly holderCount?: number;
  readonly sessionsRevokedCount?: number;
}

interface IdempotentRequest {
  readonly key: string;
  readonly method: 'POST' | 'PATCH' | 'DELETE';
  /** The set of the path; a create has none. */
  readonly id?: string;
  readonly body?: unknown;
  readonly query?: unknown;
  readonly status: number;
}

interface UpdateBody {
  readonly version: number;
  readonly name?: string | undefined;
  readonly permissions?: readonly PermissionKey[] | undefined;
}

interface Holder {
  readonly id: string;
  readonly grants: PermissionGrants;
}

/**
 * Creating, editing and deleting permission sets (P1-18). Every method that changes something runs
 * in one READ COMMITTED transaction that starts with `beginManagement` (management lock, caller
 * read again), so it is serialized with every other operator and permission-set write; the audit
 * entry is written in the same transaction.
 */
@Injectable()
export class PermissionSetsService implements OnModuleInit {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PermissionService) private readonly permissions: PermissionService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(IdempotencyService) private readonly idempotency: IdempotencyService,
    @Inject(IdempotencyHasher) private readonly requestHasher: IdempotencyHasher,
  ) {}

  onModuleInit(): void {
    this.audit.registry.register(...PERMISSION_SET_AUDIT_ACTIONS);
  }

  // ------------------------------------------------------------------ reading
  // Decided by the permission guard alone (`operators.view`); they change nothing and take no lock.

  get(caller: CallerRef, id: string): Promise<PermissionSetView> {
    return this.read((tx) => this.answer(tx, caller, id));
  }

  /** Everyone who has the set, so that the screen need not load every operator. */
  listOperators(id: string, query: { cursor?: string; limit?: number }) {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const afterId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, idCursor).i;
    return this.read(async (tx) => {
      if ((await repo.findSet(tx, id)) === undefined) throw notFound();
      const rows = await repo.holdersOfSet(tx, id, {
        limit: limit + 1,
        ...(afterId === undefined ? {} : { afterId }),
      });
      const items = rows.slice(0, limit);
      const last = items[items.length - 1];
      return {
        items,
        page:
          rows.length > limit && last !== undefined
            ? { nextCursor: encodeCursor({ i: last.operatorId }) }
            : {},
      };
    });
  }

  // ------------------------------------------------------------------ changes

  /**
   * Once per (caller, key). The first response is stored, so a replay gets it, also when the set
   * has been changed or deleted since; only `callerAccess` is computed again (ADR 0020).
   */
  async create(
    caller: CallerRef,
    key: string,
    body: { name: string; permissions: readonly PermissionKey[] },
  ): Promise<PermissionSetView> {
    const call = { key, method: 'POST' as const, body, status: 201 };
    return this.onceAnswer(caller, call, (tx) => this.createIn(tx, caller, body));
  }

  private async createIn(
    tx: Transaction,
    caller: CallerRef,
    input: { name: string; permissions: readonly PermissionKey[] },
  ): Promise<string> {
    const actor = await beginManagement(tx, this.permissions, caller, MANAGE);
    const keys = [...input.permissions].sort();
    if (!canGrantSet(actor.snapshot.grants, { systemKey: null, keys }, null)) throw cannotGrant();
    if (await repo.setNameTaken(tx, input.name)) throw nameTaken();
    const id = await repo.insertSet(tx, input.name);
    await repo.addSetItems(tx, id, keys);
    await this.record(tx, actor, 'permission_set.created', id, {
      name: { new: input.name },
      added: keys,
      removed: [],
    });
    return id;
  }

  /**
   * Who may edit (all must hold):
   *  - every key of the RESULTING set is held by the caller for all branches (contract);
   *  - a change or delete also needs every key the set holds NOW, even when nobody is assigned;
   *  - removing keys also needs the caller to cover every operator who holds the set;
   *  - an organization-level key cannot enter a set that is assigned to one branch (ADR 0017).
   * A change of the keys raises `auth_version` of every holder, and losing `mobile.use` with the
   * last set that gave it ends the holder's mobile sessions.
   */
  async update(
    caller: CallerRef,
    key: string | undefined,
    id: string,
    body: UpdateBody,
  ): Promise<PermissionSetView> {
    if (key === undefined) {
      return this.write(async (tx) =>
        this.answer(tx, caller, await this.updateIn(tx, caller, id, body)),
      );
    }
    const call = { key, method: 'PATCH' as const, id, body, status: 200 };
    return this.onceAnswer(caller, call, (tx) => this.updateIn(tx, caller, id, body));
  }

  private async updateIn(
    tx: Transaction,
    caller: CallerRef,
    id: string,
    body: UpdateBody,
  ): Promise<string> {
    const actor = await beginManagement(tx, this.permissions, caller, MANAGE);
    const set = await this.editable(tx, id, body.version);

    // A key that left the catalogue grants nothing: it is neither required of the caller nor kept
    // when the list is replaced.
    const current = set.permissions.filter((k) => CATALOGUE.has(k));
    const wanted: readonly string[] = body.permissions ?? current;
    const added = wanted.filter((k) => !current.includes(k)).sort();
    const removed =
      body.permissions === undefined
        ? []
        : set.permissions.filter((k) => !wanted.includes(k)).sort();
    const newName = body.name ?? set.name;
    const renamed = newName !== set.name;
    const keysChanged = added.length > 0 || removed.length > 0;

    // The holders' rows are locked before the set row is taken FOR UPDATE (see `lockManagement`
    // for why holding it FOR SHARE already is safe). The list cannot change meanwhile:
    // assignments are only written under the management lock.
    const assignments = keysChanged ? await repo.assignmentsOfSet(tx, set.id) : [];
    const holders: Holder[] = [];
    for (const operatorId of new Set(assignments.map((a) => a.operatorId))) {
      const target = await this.permissions.loadTargetGrantsIn(tx, operatorId);
      holders.push({ id: target.operatorId, grants: target.grants });
    }
    await repo.lockSetForUpdate(tx, set.id);

    const grants = actor.snapshot.grants;
    if (!canGrantSet(grants, { systemKey: null, keys: wanted }, null)) throw cannotGrant();
    // A set that has an owner-only key now is changed by an Owner only, also to take the key out.
    if (!holdsAll(grants, current.filter(isOwnerOnly))) throw cannotGrant();
    const usage: PermissionSetUsage =
      assignments.length === 0
        ? { unused: true }
        : {
            unused: false,
            assignedScopes: assignments.map((a) => a.branchId),
            assignees: holders.map((h) => h.grants),
          };
    if (!canEditPermissionSet(grants, { addedKeys: added, removedKeys: removed }, usage)) {
      // The added keys passed above, so it is a holder the caller does not cover.
      if (!grants.isOwner && holders.some((h) => h.grants.isOwner)) {
        throw problem(403, 'owner_required', 'Only an owner can do this to an owner.');
      }
      if (!grants.isOwner && holders.some((h) => holdsOwnerOnlyKey(h.grants))) {
        throw problem(
          403,
          'owner_required',
          'Only an owner can do this to an operator who has this set.',
        );
      }
      if (holders.some((h) => !covers(grants, h.grants))) {
        throw problem(
          403,
          'target_outranks_caller',
          'An operator who has this set holds permissions that you do not.',
        );
      }
      throw cannotGrant();
    }
    // Changing a set, used or not, also needs what it holds now: otherwise a weaker caller could
    // empty or rename a stronger set that nobody is assigned to.
    if ((renamed || keysChanged) && !holdsAll(grants, current)) throw cannotGrant();
    if (assignments.some((a) => a.branchId !== null) && added.some(isOrganizationLevel)) {
      throw invalidField('/permissions');
    }
    if (!renamed && !keysChanged) return set.id;
    if (renamed && (await repo.setNameTaken(tx, newName, set.id))) throw nameTaken();

    // Giving the idle exemption must not revive a session that is already past its limit: those
    // end first, under the old values (ADR 0021).
    if (added.some(isOwnerOnly)) await this.sessions.endIdleSessions(tx);

    await repo.updateSet(tx, set.id, newName);
    await repo.removeSetItems(tx, set.id, removed);
    await repo.addSetItems(tx, set.id, added);

    let sessionsRevoked = 0;
    for (const holder of holders) {
      await repo.bumpAuthVersion(tx, holder.id);
      if (!removed.includes('mobile.use')) continue;
      const after = await this.permissions.loadIn(tx, holder.id);
      if (after?.holdsAnywhere('mobile.use') === true) continue;
      const ended = await this.sessions.revokeAllOfOperator(tx, {
        operatorId: holder.id,
        reason: 'permission_revoked',
        app: 'manager_mobile',
      });
      sessionsRevoked += ended.length;
    }

    await this.record(tx, actor, 'permission_set.updated', set.id, {
      ...(renamed ? { name: { old: set.name, new: newName } } : {}),
      added,
      removed,
      ...(keysChanged
        ? { holderCount: holders.length, sessionsRevokedCount: sessionsRevoked }
        : {}),
    });
    return set.id;
  }

  /** Only a set that nobody is assigned to (archived branches and disabled operators count). */
  async delete(
    caller: CallerRef,
    key: string | undefined,
    id: string,
    version: number,
  ): Promise<void> {
    const operation = (tx: Transaction) => this.deleteIn(tx, caller, id, version);
    if (key === undefined) return this.write(operation);
    const call = { key, method: 'DELETE' as const, id, query: { version }, status: 204 };
    await this.idempotent(caller, call, operation);
  }

  private async deleteIn(
    tx: Transaction,
    caller: CallerRef,
    id: string,
    version: number,
  ): Promise<void> {
    const actor = await beginManagement(tx, this.permissions, caller, MANAGE);
    const set = await this.editable(tx, id, version);
    await repo.lockSetForUpdate(tx, set.id);
    if ((await repo.assignmentsOfSet(tx, set.id)).length > 0) throw inUse();
    const held = set.permissions.filter((k) => CATALOGUE.has(k));
    if (!holdsAll(actor.snapshot.grants, held)) throw cannotGrant();
    await repo.deleteSet(tx, set.id);
    await this.record(tx, actor, 'permission_set.deleted', set.id, {
      name: { old: set.name },
      added: [],
      removed: set.permissions,
    });
  }

  /** The set exists, is not a system set and has the version the caller read. */
  private async editable(tx: Transaction, id: string, version: number): Promise<SetRow> {
    const set = await repo.findSet(tx, id);
    if (set === undefined) throw notFound();
    if (set.systemKey !== null) {
      throw problem(
        409,
        'system_permission_set_locked',
        'A system permission set cannot be changed or deleted.',
      );
    }
    if (set.version !== version) {
      throw problem(
        409,
        'stale_version',
        'The record was changed by someone else. Reload it and try again.',
      );
    }
    return set;
  }

  private async record(
    tx: Transaction,
    actor: Actor,
    action: string,
    setId: string,
    change: Change,
  ): Promise<void> {
    const partCount = Math.max(
      1,
      Math.ceil(Math.max(change.added.length, change.removed.length) / AUDIT_KEY_GROUP),
    );
    const changeId = uuidv7(Date.now());
    for (let part = 1; part <= partCount; part++) {
      const from = (part - 1) * AUDIT_KEY_GROUP;
      const added = change.added.slice(from, from + AUDIT_KEY_GROUP);
      const removed = change.removed.slice(from, from + AUDIT_KEY_GROUP);
      await this.audit.record(tx, actor.audit, {
        action,
        entity: { type: 'permission_set', id: setId },
        changes: {
          changeId: { new: changeId },
          part: { new: part },
          partCount: { new: partCount },
          ...(added.length === 0 ? {} : { added: { new: added.join(',') } }),
          ...(removed.length === 0 ? {} : { removed: { old: removed.join(',') } }),
          ...(part > 1
            ? {}
            : {
                ...(change.name === undefined ? {} : { name: change.name }),
                addedCount: { new: change.added.length },
                removedCount: { new: change.removed.length },
                ...(change.holderCount === undefined
                  ? {}
                  : { holderCount: { new: change.holderCount } }),
                ...(change.sessionsRevokedCount === undefined
                  ? {}
                  : { sessionsRevokedCount: { new: change.sessionsRevokedCount } }),
              }),
        },
      });
    }
  }

  /** The set as stored in the database. */
  private async viewOf(tx: Transaction, id: string): Promise<PermissionSetView> {
    const set = await repo.findSet(tx, id);
    if (set === undefined) throw notFound();
    return setView(set);
  }

  private async answer(tx: Transaction, caller: CallerRef, id: string): Promise<PermissionSetView> {
    const view = await this.viewOf(tx, id);
    const [answer] = await withSetAccess(tx, this.permissions, caller.operatorId, [view]);
    return answer as PermissionSetView;
  }

  /**
   * A change that answers with the set, stored once. `callerAccess` is computed again on a replay.
   * `operatorCount` is never stored: each answer gets the one its caller may see at that moment.
   */
  private async onceAnswer(
    caller: CallerRef,
    call: IdempotentRequest,
    operation: (tx: Transaction) => Promise<string>,
  ): Promise<PermissionSetView> {
    let operatorCount: number | undefined;
    const outcome = await this.idempotent(caller, call, async (tx) => {
      const { operatorCount: count, ...record } = await this.answer(
        tx,
        caller,
        await operation(tx),
      );
      operatorCount = count;
      return record;
    });
    let stored = outcome.body as unknown as PermissionSetView;
    if (outcome.replayed) {
      // Judged by the set as it is now; a deleted one by what it was. Fields keep their places.
      const hinted = await this.read(async (tx) => {
        const row = await repo.findSet(tx, stored.id);
        const current = row === undefined ? stored : setView(row);
        const [answer] = await withSetAccess(tx, this.permissions, caller.operatorId, [current]);
        return answer as PermissionSetView;
      });
      operatorCount = hinted.operatorCount;
      stored = {
        ...stored,
        callerAccess: {
          ...stored.callerAccess,
          ...(hinted.callerAccess as PermissionSetCallerAccess),
        },
      };
    }
    return operatorCount === undefined ? stored : { ...stored, operatorCount };
  }

  /**
   * `operation` once per (caller, key). Its result (nothing for a delete) is stored with the status
   * and replayed without running it again. The scope holds the method and the set, and the digest
   * the body or the query, so the key of one request cannot answer another.
   */
  private async idempotent(
    caller: CallerRef,
    call: IdempotentRequest,
    operation: (tx: Transaction) => Promise<PermissionSetView | void>,
  ) {
    const scope = idempotencyScope({
      actor: { type: 'operator', id: caller.operatorId },
      method: call.method,
      routeTemplate:
        call.id === undefined
          ? '/api/v1/permission-sets'
          : '/api/v1/permission-sets/:permissionSetId',
      ...(call.id === undefined ? {} : { params: { permissionSetId: call.id } }),
    });
    const requestHash = this.requestHasher.hash({ scope, body: call.body, query: call.query });
    try {
      return await this.idempotency.run({ scope, key: call.key, requestHash }, async (tx) => {
        const result = await operation(tx);
        return result === undefined
          ? { status: call.status }
          : {
              status: call.status,
              body: { ...result } as unknown as JsonValue,
              userText: ['name'],
            };
      });
    } catch (err) {
      throw translateSetError(err);
    }
  }

  private async read<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    try {
      return await this.database.withTransaction(
        { isolation: 'read committed', readOnly: true },
        work,
      );
    } catch (err) {
      throw translateSetError(err);
    }
  }

  private async write<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    try {
      return await this.database.withTransaction({ isolation: 'read committed' }, work);
    } catch (err) {
      throw translateSetError(err);
    }
  }
}
