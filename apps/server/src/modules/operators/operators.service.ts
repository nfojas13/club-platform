import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { PERMISSION_KEYS, type FieldProblem, type PermissionKey } from '@club/contracts';
import {
  canGrantSet,
  assignmentKey,
  canManageOperator,
  covers,
  diffAssignments,
  holdsOwnerOnlyKey,
  isOrganizationLevel,
  isOwnerOnly,
  type OperatorCallerAccess,
} from '@club/domain';
import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';
import {
  Database,
  DatabaseQueryError,
  IdempotencyHasher,
  IdempotencyService,
  idempotencyScope,
  type JsonValue,
  type Transaction,
  type UserTextField,
} from '../../db/index.js';
import {
  operatorAdminRepository as repo,
  type OperatorRow,
} from '../../db/operator-admin-repository.js';
import { PermissionService, type PermissionSnapshot } from '../../auth/permissions/index.js';
import { AuditService } from '../audit/index.js';
import { PasswordHasher, QueueFullError, RateLimitedError, UnlockService } from '../auth/index.js';
import { SessionService } from '../sessions/index.js';
import {
  setView,
  withOperatorAccess,
  withSetAccess,
  type PermissionSetView,
} from './caller-access.js';
import { decodeCursor, encodeCursor, idCursor, offsetCursor, sessionCursor } from './cursor.js';
import { beginManagement, type Actor, type CallerRef } from './management.js';
import { OPERATOR_AUDIT_ACTIONS } from './operators.audit.js';
import { OPERATORS_OPTIONS, type OperatorsOptions } from './operators.options.js';
import { checkTemporaryPassword } from './temporary-password.js';
import { DEFAULT_LIMIT } from './validation.js';

export type { CallerRef };

export interface AssignmentView {
  readonly id: string;
  readonly permissionSetId: string;
  readonly branchId?: string;
}

export interface OperatorView {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  readonly status: 'active' | 'disabled';
  readonly mustChangePassword: boolean;
  readonly assignments: AssignmentView[];
  readonly version: number;
  readonly mustChangeBy?: string;
  /** Present with `mustChangeBy`; as of this answer. */
  readonly mustChangeExpired?: boolean;
  readonly callerAccess?: OperatorCallerAccess;
}

export interface Page<T> {
  readonly items: T[];
  readonly page: { readonly nextCursor?: string };
}

interface Target {
  readonly id: string;
  readonly status: string;
  readonly grants: PermissionSnapshot['grants'];
  readonly row: OperatorRow;
}

export interface IdempotentCall {
  readonly key: string;
  readonly method: 'POST';
  /** The route template with `:name` parameters, as Nest matched it. */
  readonly routeTemplate: string;
  readonly params?: Readonly<Record<string, string>>;
  /** The validated body; only a keyed digest of it is stored. */
  readonly body: unknown;
  readonly status: number;
}

/** Assignments per audit field: 20 x (36 + 1 + 36 + 1) characters stays under the 2000 of the field. */
const AUDIT_GROUP = 20;

export const OPERATORS_MANAGE: PermissionKey = 'operators.manage';

const problem = (status: number, code: string, detail: string): ProblemException =>
  new ProblemException(status, code, detail);

const staleVersion = (): ProblemException =>
  problem(409, 'stale_version', 'The record was changed by someone else. Reload it and try again.');

const sameId = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** A failure that has a meaning for the caller. Anything else is rethrown untouched. */
export function translateError(err: unknown): unknown {
  if (err instanceof DatabaseQueryError) {
    if (err.code === '23505' && err.constraint === 'operators_username_lower_key') {
      return problem(409, 'username_taken', 'That username is already in use.');
    }
    if (err.code === '23514' && err.constraint?.startsWith('operators_display_name') === true) {
      return new ProblemException(
        400,
        ProblemCodes.validationFailed,
        'One or more fields are not valid.',
        [{ pointer: '/displayName', code: 'invalid_value' }],
      );
    }
    if (err.code === '55P03') {
      return problem(409, 'operation_in_progress', 'Another change is in progress. Retry shortly.');
    }
  }
  return err;
}

/**
 * Operators, their sessions and their assignments (P1-17). Every method that changes something
 * runs in one READ COMMITTED transaction that first takes the management lock (`lockManagement`),
 * then re-reads the caller with their session and `auth_version` (`loadForUpdateIn`), then the
 * target (`loadTargetGrantsIn`), and only then decides. Nothing read before the lock, and nothing
 * cached (not even the guard's snapshot), is used for a decision. The audit entry is written in the
 * same transaction, so a failed entry rolls the change back.
 */
@Injectable()
export class OperatorsService implements OnModuleInit {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PermissionService) private readonly permissions: PermissionService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(PasswordHasher) private readonly hasher: PasswordHasher,
    @Inject(IdempotencyService) private readonly idempotency: IdempotencyService,
    @Inject(IdempotencyHasher) private readonly requestHasher: IdempotencyHasher,
    @Inject(OPERATORS_OPTIONS) private readonly options: OperatorsOptions,
    @Inject(UnlockService) private readonly unlocks: UnlockService,
  ) {}

  onModuleInit(): void {
    this.audit.registry.register(...OPERATOR_AUDIT_ACTIONS);
  }

  // ------------------------------------------------------------------ reading
  // Reads are decided by the permission guard alone (organization scope, `operators.view` or
  // `operators.manage`); they change nothing, so they take no lock.

  async list(
    caller: CallerRef,
    query: { cursor?: string; limit?: number; status?: string; q?: string },
  ): Promise<Page<OperatorView>> {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const afterId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, idCursor).i;
    return this.read(async (tx) => {
      const rows = await repo.list(tx, {
        limit: limit + 1,
        ...(afterId === undefined ? {} : { afterId }),
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.q === undefined ? {} : { prefix: query.q }),
      });
      const page = rows.slice(0, limit);
      const views = await this.views(tx, caller, page);
      const last = page[page.length - 1];
      return {
        items: views,
        page:
          rows.length > limit && last !== undefined
            ? { nextCursor: encodeCursor({ i: last.id }) }
            : {},
      };
    });
  }

  async get(caller: CallerRef, id: string): Promise<OperatorView> {
    return this.read(async (tx) => {
      const row = await repo.find(tx, id);
      if (row === undefined) throw problem(404, 'not_found', 'Not found.');
      return (await this.views(tx, caller, [row]))[0] as OperatorView;
    });
  }

  async listSessions(id: string, query: { cursor?: string; limit?: number }) {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const after =
      query.cursor === undefined ? undefined : decodeCursor(query.cursor, sessionCursor);
    return this.read(async (tx) => {
      if ((await repo.find(tx, id)) === undefined) throw problem(404, 'not_found', 'Not found.');
      const rows = await repo.listSessions(tx, id, {
        limit: limit + 1,
        ...(after === undefined ? {} : { after: { createdAt: after.t, id: after.i } }),
      });
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map((s) => ({
          id: s.id,
          app: s.app,
          ...(s.deviceLabel === null ? {} : { deviceLabel: s.deviceLabel }),
          createdAt: s.createdAt,
          lastUsedAt: s.lastUsedAt,
          expiresAt: s.expiresAt,
          absoluteExpiresAt: s.absoluteExpiresAt,
        })),
        page:
          rows.length > limit && last !== undefined
            ? { nextCursor: encodeCursor({ t: last.cursorCreatedAt, i: last.id }) }
            : {},
      };
    });
  }

  /** `callerIsOwner`: whether the caller may put an owner-only key into a set (ADR 0021). */
  listPermissions(callerIsOwner: boolean, query: { cursor?: string; limit?: number }) {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const offset = query.cursor === undefined ? 0 : decodeCursor(query.cursor, offsetCursor).o;
    const items = PERMISSION_KEYS.slice(offset, offset + limit).map((key) => ({
      key,
      area: key.split('.')[0] ?? '',
      ...(isOwnerOnly(key) ? { ownerOnly: true, callerMayGrant: callerIsOwner } : {}),
    }));
    const next = offset + limit;
    return {
      items,
      page: next < PERMISSION_KEYS.length ? { nextCursor: encodeCursor({ o: next }) } : {},
    };
  }

  /** The read-only view of permission sets; the changes are in `PermissionSetsService`. */
  async listPermissionSets(
    caller: CallerRef,
    query: { cursor?: string; limit?: number },
  ): Promise<Page<PermissionSetView>> {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const afterId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, idCursor).i;
    return this.read(async (tx) => {
      const rows = await repo.listSets(tx, {
        limit: limit + 1,
        ...(afterId === undefined ? {} : { afterId }),
      });
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: await withSetAccess(tx, this.permissions, caller.operatorId, page.map(setView)),
        page:
          rows.length > limit && last !== undefined
            ? { nextCursor: encodeCursor({ i: last.id }) }
            : {},
      };
    });
  }

  // ------------------------------------------------------------------ passwords

  /**
   * Checks what does not depend on the target (length after NFKC, common passwords) and hashes with
   * the auth module's hasher. Done before the transaction, so that hashing never runs while the
   * management lock is held. Throws 400 `validation_failed` with the code of the contract, or 429
   * when too many hashes already wait.
   */
  async hashTemporaryPassword(password: string): Promise<string> {
    this.assertPasswordAllowed(password, '', '');
    try {
      return await this.hasher.hash(password);
    } catch (err) {
      if (err instanceof QueueFullError) throw new RateLimitedError(1);
      throw err;
    }
  }

  private assertPasswordAllowed(password: string, username: string, displayName: string): void {
    const issue = checkTemporaryPassword(password, { username, displayName });
    if (issue !== undefined) {
      throw new ProblemException(
        400,
        ProblemCodes.validationFailed,
        'One or more fields are not valid.',
        [{ pointer: '/temporaryPassword', code: issue }],
      );
    }
  }

  // ------------------------------------------------------------------ idempotent changes

  /**
   * A create, once per (caller, key). The first response is stored, so a replay gets it, whatever
   * has happened to the operator since; only `callerAccess` and `mustChangeExpired` are computed
   * again, because they describe the moment of the answer (ADR 0020). The temporary password is in
   * the request, never in the response or in anything stored, and the digest of the request is an
   * HMAC.
   */
  async idempotentCreate(
    caller: CallerRef,
    call: IdempotentCall,
    operation: (tx: Transaction) => Promise<string>,
  ): Promise<OperatorView> {
    const outcome = await this.once(
      caller,
      call,
      async (tx) =>
        ({
          ...(await this.viewOf(tx, caller, await operation(tx))),
        }) as unknown as JsonValue,
      ['username', 'displayName'],
    );
    const stored = outcome.body as unknown as OperatorView;
    return outcome.replayed ? this.refreshed(caller, stored) : stored;
  }

  /**
   * A stored response with what belongs to this moment computed again, from the target's current
   * assignments. The fields keep their places, so an unchanged replay is byte for byte the same.
   */
  private refreshed(caller: CallerRef, stored: OperatorView): Promise<OperatorView> {
    return this.read(async (tx) => {
      const current = await this.records(tx, [(await repo.find(tx, stored.id)) as OperatorRow]);
      const [hinted] = await withOperatorAccess(tx, this.permissions, caller.operatorId, current);
      return {
        ...stored,
        callerAccess: {
          ...stored.callerAccess,
          ...(hinted?.callerAccess as OperatorCallerAccess),
        },
        ...(stored.mustChangeBy === undefined
          ? {}
          : { mustChangeExpired: await repo.deadlinePassed(tx, stored.mustChangeBy) }),
      };
    });
  }

  /**
   * Runs `operation` once per (caller, key): the key, the route and the digest of the request are
   * kept (with the idempotency lock taken first). The stored response is `{ operatorId }` and the
   * status only: a temporary password is in the request, never in anything stored. The answer to
   * the client, on the first call and on a replay alike, is the operator as it is now, so a replay
   * never hands out a stale `version`. For changes to an existing operator; a create uses
   * `idempotentCreate`.
   */
  async idempotent(
    caller: CallerRef,
    call: IdempotentCall,
    operation: (tx: Transaction) => Promise<string>,
  ): Promise<OperatorView> {
    const outcome = await this.once(caller, call, async (tx) => ({
      operatorId: await operation(tx),
    }));
    return this.get(caller, (outcome.body as { operatorId: string }).operatorId);
  }

  /** `operation` once per (caller, key). What it returns is stored, and replayed without running it. */
  private async once(
    caller: CallerRef,
    call: IdempotentCall,
    operation: (tx: Transaction) => Promise<JsonValue | undefined>,
    userText: readonly UserTextField[] = [],
  ) {
    const scope = idempotencyScope({
      actor: { type: 'operator', id: caller.operatorId },
      method: call.method,
      routeTemplate: call.routeTemplate,
      ...(call.params === undefined ? {} : { params: call.params }),
    });
    const requestHash = this.requestHasher.hash({ scope, body: call.body });
    try {
      return await this.idempotency.run({ scope, key: call.key, requestHash }, async (tx) => ({
        status: call.status,
        body: await operation(tx),
        userText,
      }));
    } catch (err) {
      throw translateError(err);
    }
  }

  /**
   * Ends the login throttle of an operator (ADR 0017). Owners only, and not on their own account.
   * The same key and body again does nothing, so a late retry cannot wipe failures counted since.
   * The operator row does not change, so there is no version.
   */
  async unlockLogin(
    caller: CallerRef,
    id: string,
    call: { key: string; routeTemplate: string; body: { reason: string } },
  ): Promise<void> {
    const outcome = await this.once(
      caller,
      { ...call, method: 'POST', params: { operatorId: id }, status: 204 },
      async (tx) => {
        const actor = await this.begin(tx, caller);
        // Before any lookup, so that a non-owner learns nothing about the target.
        if (!actor.snapshot.grants.isOwner) {
          throw problem(403, 'owner_required', 'Only an owner can do this.');
        }
        await this.unlocks.unlockLoginIn(tx, {
          actorOperatorId: actor.id,
          targetOperatorId: id,
          reason: call.body.reason,
          app: actor.app,
        });
        return undefined;
      },
    );
    if (!outcome.replayed) this.unlocks.logUnlocked(id);
  }

  /** Creates an operator with no access. The caller supplied the hash (see `hashTemporaryPassword`). */
  async createIn(
    tx: Transaction,
    caller: CallerRef,
    input: {
      username: string;
      displayName: string;
      temporaryPassword: string;
      passwordHash: string;
    },
  ): Promise<string> {
    const actor = await this.begin(tx, caller);
    this.assertPasswordAllowed(input.temporaryPassword, input.username, input.displayName);
    if (await repo.usernameTaken(tx, input.username)) {
      throw problem(409, 'username_taken', 'That username is already in use.');
    }
    const id = await repo.insert(tx, {
      username: input.username,
      displayName: input.displayName,
      passwordHash: input.passwordHash,
      temporaryPasswordHours: this.options.temporaryPasswordHours,
    });
    const created = (await repo.find(tx, id)) as OperatorRow;
    await this.record(tx, actor, 'operator.created', id, undefined, {
      username: { new: created.username },
      displayName: { new: created.displayName },
      status: { new: created.status },
      ...(created.mustChangeBy === null ? {} : { mustChangeBy: { new: created.mustChangeBy } }),
    });
    return id;
  }

  async resetPasswordIn(
    tx: Transaction,
    caller: CallerRef,
    id: string,
    input: { version: number; temporaryPassword: string; passwordHash: string },
  ): Promise<string> {
    const actor = await this.begin(tx, caller);
    const target = await this.loadTarget(tx, actor, id, { allowSelf: false });
    if (target.row.version !== input.version) throw staleVersion();
    this.assertPasswordAllowed(
      input.temporaryPassword,
      target.row.username,
      target.row.displayName,
    );
    // Idle-expired sessions end as such first, so that the count is of live ones (ADR 0021).
    await this.sessions.endIdleSessions(tx, { operatorId: target.id });
    const live = await repo.countActiveSessions(tx, target.id);
    // The trigger ends every session (`password_reset`) and raises auth_version; no keep_session is
    // set, so the administrator's reset keeps none. `must_change_by` is the deadline login checks.
    await repo.setTemporaryPassword(
      tx,
      target.id,
      input.passwordHash,
      this.options.temporaryPasswordHours,
    );
    const after = (await repo.find(tx, target.id)) as OperatorRow;
    await this.record(tx, actor, 'operator.password_reset', target.id, undefined, {
      credentialChanged: { new: true },
      ...(after.mustChangeBy === null ? {} : { mustChangeBy: { new: after.mustChangeBy } }),
      sessionsRevokedCount: { new: live },
    });
    return target.id;
  }

  async disableIn(
    tx: Transaction,
    caller: CallerRef,
    id: string,
    input: { version: number; reason: string },
  ): Promise<string> {
    const actor = await this.begin(tx, caller);
    const target = await this.loadTarget(tx, actor, id, { allowSelf: false });
    if (target.row.version !== input.version) throw staleVersion();
    if (target.row.status === 'disabled') {
      throw problem(409, 'operator_already_disabled', 'The operator is already disabled.');
    }
    await this.assertNotLastOwner(tx, target);
    await this.sessions.endIdleSessions(tx, { operatorId: target.id });
    const live = await repo.countActiveSessions(tx, target.id);
    // The trigger revokes every session (`disabled`) and raises auth_version.
    await repo.disable(tx, target.id);
    await this.record(tx, actor, 'operator.disabled', target.id, input.reason, {
      status: { old: 'active', new: 'disabled' },
      sessionsRevokedCount: { new: live },
    });
    return target.id;
  }

  async enableIn(
    tx: Transaction,
    caller: CallerRef,
    id: string,
    input: { version: number; reason: string },
  ): Promise<string> {
    const actor = await this.begin(tx, caller);
    const target = await this.loadTarget(tx, actor, id, { allowSelf: false });
    if (target.row.version !== input.version) throw staleVersion();
    if (target.row.status === 'active') {
      throw problem(409, 'operator_not_disabled', 'The operator is not disabled.');
    }
    await repo.enable(tx, target.id);
    await this.record(tx, actor, 'operator.enabled', target.id, input.reason, {
      status: { old: 'disabled', new: 'active' },
    });
    return target.id;
  }

  // ------------------------------------------------------------------ other changes

  /** Renaming follows the target rule, because renaming a stronger operator is spoofing (ADR 0017). */
  async update(
    caller: CallerRef,
    id: string,
    body: { version: number; displayName?: string },
  ): Promise<OperatorView> {
    return this.write(async (tx) => {
      const actor = await this.begin(tx, caller);
      const target = await this.loadTarget(tx, actor, id, { allowSelf: true });
      if (target.row.version !== body.version) throw staleVersion();
      if (body.displayName !== undefined && body.displayName !== target.row.displayName) {
        await repo.rename(tx, target.id, body.displayName);
        await this.record(tx, actor, 'operator.updated', target.id, undefined, {
          displayName: { old: target.row.displayName, new: body.displayName },
        });
      }
      return this.viewOf(tx, caller, target.id);
    });
  }

  async revokeSessions(caller: CallerRef, id: string): Promise<void> {
    await this.write(async (tx) => {
      const actor = await this.begin(tx, caller);
      const target = await this.loadTarget(tx, actor, id, { allowSelf: true });
      const revoked = await this.sessions.revokeAllOfOperator(tx, {
        operatorId: target.id,
        reason: 'revoked_by_operator',
      });
      // Under the target's row lock, like a disable or a reset (README: lock order).
      await repo.bumpAuthVersion(tx, target.id);
      // The action and its entity type belong to the sessions wiring (the contract names the
      // action; the registry gives it the entity type operator_session). The entity id is the
      // operator whose sessions ended: there is no single session. The natural type would be
      // `operator`, but the registry binds this action to operator_session; the contract has no
      // x-audit-entity, so changing it is a lead-architect decision.
      await this.audit.record(tx, actor.audit, {
        action: 'operator_session.revoked_all',
        entity: { type: 'operator_session', id: target.id },
        changes: { sessionsRevokedCount: { new: revoked.length } },
      });
    });
  }

  async replaceAssignments(
    caller: CallerRef,
    id: string,
    body: {
      version: number;
      assignments: readonly { permissionSetId: string; branchId?: string | undefined }[];
    },
  ): Promise<OperatorView> {
    return this.write(async (tx) => {
      const actor = await this.begin(tx, caller);
      const target = await this.loadTarget(tx, actor, id, { allowSelf: false });
      if (target.row.version !== body.version) throw staleVersion();

      const wanted = body.assignments.map((a, index) => ({
        index,
        permissionSetId: a.permissionSetId,
        branchId: a.branchId ?? null,
      }));
      const current = await repo.assignmentsOf(tx, [target.id]);
      const diff = diffAssignments(current, wanted);

      // Sets FOR SHARE (and their items, read after), then the branches FOR SHARE: a set edit or a
      // branch archive that is running waits for this transaction, or is seen here.
      const setIds = [...new Set([...wanted, ...current].map((a) => a.permissionSetId))];
      const sets = new Map(
        (await this.permissions.loadSetsForGrantIn(tx, setIds)).map((s) => [s.id, s]),
      );
      const branchIds = [
        ...new Set(wanted.flatMap((a) => (a.branchId === null ? [] : [a.branchId]))),
      ];
      const branches = new Map((await repo.lockBranches(tx, branchIds)).map((b) => [b.id, b]));

      const invalid: FieldProblem[] = [];
      const seen = new Set<string>();
      for (const a of wanted) {
        const key = `${a.permissionSetId}@${a.branchId ?? 'all'}`;
        if (seen.has(key)) {
          invalid.push({ pointer: `/assignments/${a.index}`, code: 'invalid_value' });
          continue;
        }
        seen.add(key);
        if (!sets.has(a.permissionSetId)) {
          invalid.push({
            pointer: `/assignments/${a.index}/permissionSetId`,
            code: 'invalid_value',
          });
        }
        if (a.branchId !== null && !branches.has(a.branchId)) {
          invalid.push({ pointer: `/assignments/${a.index}/branchId`, code: 'invalid_value' });
        }
      }
      for (const a of diff.added) {
        const set = sets.get(a.permissionSetId);
        if (set === undefined || a.branchId === null) continue;
        const branch = branches.get(a.branchId);
        const orgLevel = set.systemKey === 'owner' || set.keys.some(isOrganizationLevel);
        // An archived branch grants nothing and takes no new assignment (ADR 0017).
        if (branch !== undefined && (branch.status !== 'active' || orgLevel)) {
          invalid.push({ pointer: `/assignments/${a.index}/branchId`, code: 'invalid_value' });
        }
      }
      if (invalid.length > 0) {
        throw new ProblemException(
          400,
          ProblemCodes.validationFailed,
          'One or more fields are not valid.',
          invalid,
        );
      }

      // No privilege escalation: the caller can only give what they hold, where they hold it (the
      // Owner set only if they are an owner), and can only take away what they could have given.
      const grantable = (a: { permissionSetId: string; branchId: string | null }): boolean => {
        const set = sets.get(a.permissionSetId);
        return set !== undefined && canGrantSet(actor.snapshot.grants, set, a.branchId);
      };
      if (![...diff.added, ...diff.removed].every(grantable)) {
        throw problem(
          403,
          'cannot_grant_permission',
          'You cannot grant or remove a permission you do not hold.',
        );
      }

      const ownerSetIds = new Set(
        [...sets.values()].filter((s) => s.systemKey === 'owner').map((s) => s.id),
      );
      const hadOwner = current.some(
        (a) => ownerSetIds.has(a.permissionSetId) && a.branchId === null,
      );
      const keepsOwner = wanted.some(
        (a) => ownerSetIds.has(a.permissionSetId) && a.branchId === null,
      );
      if (hadOwner && !keepsOwner) await this.assertNotLastOwner(tx, target);

      if (diff.added.length > 0 || diff.removed.length > 0) {
        // Giving the idle exemption must not revive a session that is already past its limit: those
        // end first, under the old values (ADR 0021).
        if (diff.added.some((a) => sets.get(a.permissionSetId)?.keys.some(isOwnerOnly))) {
          await this.sessions.endIdleSessions(tx);
        }
        await repo.deleteAssignments(
          tx,
          diff.removed.map((a) => a.id),
        );
        await repo.insertAssignments(tx, target.id, diff.added);
        await repo.touchForAssignments(tx, target.id);

        // Mobile sessions end when mobile.use is gone (ADR 0017); other sessions keep going and
        // pick up the new permissions through auth_version.
        const after = await this.permissions.loadIn(tx, target.id);
        const revoked =
          after?.holdsAnywhere('mobile.use') === true
            ? []
            : await this.sessions.revokeAllOfOperator(tx, {
                operatorId: target.id,
                reason: 'permission_revoked',
                app: 'manager_mobile',
              });

        // Every added and removed assignment is recorded in full (never cut): the entries are written in
        // groups, several audit rows in this transaction, so a field stays inside its length limit.
        const keys = (rows: readonly { permissionSetId: string; branchId: string | null }[]) =>
          rows.map((a) => assignmentKey(a.permissionSetId, a.branchId));
        const added = keys(diff.added);
        const removed = keys(diff.removed);
        const groups = Math.max(1, Math.ceil(Math.max(added.length, removed.length) / AUDIT_GROUP));
        for (let g = 0; g < groups; g++) {
          const from = g * AUDIT_GROUP;
          const addedHere = added.slice(from, from + AUDIT_GROUP);
          const removedHere = removed.slice(from, from + AUDIT_GROUP);
          await this.record(tx, actor, 'operator.assignments_replaced', target.id, undefined, {
            ...(g === 0
              ? {
                  addedCount: { new: added.length },
                  removedCount: { new: removed.length },
                  sessionsRevokedCount: { new: revoked.length },
                }
              : {}),
            ...(addedHere.length === 0 ? {} : { added: { new: addedHere.join(',') } }),
            ...(removedHere.length === 0 ? {} : { removed: { old: removedHere.join(',') } }),
          });
        }
      }
      return this.viewOf(tx, caller, target.id);
    });
  }

  // ------------------------------------------------------------------ rules

  private begin(tx: Transaction, caller: CallerRef): Promise<Actor> {
    return beginManagement(tx, this.permissions, caller, OPERATORS_MANAGE);
  }

  /**
   * The target, locked FOR UPDATE (404 when it does not exist), and the target rule (ADR 0017): not
   * yourself (where the endpoint says so), an owner only by an owner, and only an operator whose
   * permissions, in every branch, you hold yourself. "Self" is decided from the canonical row ids.
   */
  private async loadTarget(
    tx: Transaction,
    actor: Actor,
    id: string,
    options: { allowSelf: boolean },
  ): Promise<Target> {
    const found = await this.permissions.loadTargetGrantsIn(tx, id);
    const row = await repo.find(tx, found.operatorId);
    if (row === undefined) throw problem(404, ProblemCodes.notFound, 'Not found.');
    const target: Target = {
      id: found.operatorId,
      status: found.status,
      grants: found.grants,
      row,
    };
    if (sameId(actor.id, target.id)) {
      if (options.allowSelf) return target;
      throw problem(403, 'cannot_modify_self', 'You cannot do this to your own account.');
    }
    const grants = actor.snapshot.grants;
    if (!canManageOperator(grants, target.grants, { callerId: actor.id, targetId: target.id })) {
      if (target.grants.isOwner && !grants.isOwner) {
        throw problem(403, 'owner_required', 'Only an owner can do this to an owner.');
      }
      if (holdsOwnerOnlyKey(target.grants) && !grants.isOwner) {
        throw problem(403, 'owner_required', 'Only an owner can do this to this account.');
      }
      if (!covers(grants, target.grants)) {
        throw problem(
          403,
          'target_outranks_caller',
          'That operator holds permissions that you do not.',
        );
      }
      throw problem(403, ProblemCodes.forbidden, 'You do not have permission to do this.');
    }
    return target;
  }

  /** One owner must always remain: an active operator with the Owner set for all branches. */
  private async assertNotLastOwner(tx: Transaction, target: Target): Promise<void> {
    if (!target.grants.isOwner || target.status !== 'active') return;
    if ((await repo.countActiveOwnersExcept(tx, target.id)) === 0) {
      throw problem(
        409,
        'last_owner_required',
        'The last active owner cannot be changed this way.',
      );
    }
  }

  // ------------------------------------------------------------------ plumbing

  private async record(
    tx: Transaction,
    actor: Actor,
    action: string,
    entityId: string,
    reason: string | undefined,
    changes: Readonly<Record<string, { readonly old?: unknown; readonly new?: unknown }>>,
  ): Promise<void> {
    await this.audit.record(tx, actor.audit, {
      action,
      entity: { type: 'operator', id: entityId },
      ...(reason === undefined ? {} : { reason }),
      changes,
    });
  }

  /** The answer to a change is read in the transaction of the change: what was written, nothing later. */
  private async viewOf(tx: Transaction, caller: CallerRef, id: string): Promise<OperatorView> {
    const row = (await repo.find(tx, id)) as OperatorRow;
    return (await this.views(tx, caller, [row]))[0] as OperatorView;
  }

  private async views(
    tx: Transaction,
    caller: CallerRef,
    rows: readonly OperatorRow[],
  ): Promise<OperatorView[]> {
    const views = await withOperatorAccess(
      tx,
      this.permissions,
      caller.operatorId,
      await this.records(tx, rows),
    );
    const expired = new Map(rows.map((r) => [r.id, r.mustChangeExpired]));
    return views.map((view) => ({
      ...view,
      ...(view.mustChangeBy === undefined
        ? {}
        : { mustChangeExpired: expired.get(view.id) === true }),
    }));
  }

  private async records(tx: Transaction, rows: readonly OperatorRow[]): Promise<OperatorView[]> {
    const assignments = await repo.assignmentsOf(
      tx,
      rows.map((r) => r.id),
    );
    return rows.map((r) => ({
      id: r.id,
      username: r.username,
      displayName: r.displayName,
      status: r.status,
      mustChangePassword: r.mustChangePassword,
      assignments: assignments
        .filter((a) => a.operatorId === r.id)
        .map((a) => ({
          id: a.id,
          permissionSetId: a.permissionSetId,
          ...(a.branchId === null ? {} : { branchId: a.branchId }),
        })),
      version: r.version,
      ...(r.mustChangePassword && r.mustChangeBy !== null ? { mustChangeBy: r.mustChangeBy } : {}),
    }));
  }

  private async read<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    try {
      return await this.database.withTransaction(
        { isolation: 'read committed', readOnly: true },
        work,
      );
    } catch (err) {
      throw translateError(err);
    }
  }

  private async write<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    try {
      return await this.database.withTransaction({ isolation: 'read committed' }, work);
    } catch (err) {
      throw translateError(err);
    }
  }
}
