import { Inject, Injectable } from '@nestjs/common';
import { PERMISSION_KEYS, type FieldProblem } from '@club/contracts';
import {
  canGrant,
  checkPassword,
  diffAssignments,
  effectiveGrants,
  firstUncovered,
  holdsEverywhere,
  isOrganizationLevel,
  normalizePassword,
  type EffectiveGrants,
} from '@club/domain';
import { ProblemException } from '../../common/errors/problem.js';
import { Database, DatabaseQueryError, type Transaction } from '../../db/index.js';
import {
  operatorsRepository as repo,
  type GrantRow,
  type OperatorRow,
  type SetRow,
} from '../../db/operators-repository.js';
import type { Principal } from './access.js';
import { decodeCursor, encodeCursor, idCursor, offsetCursor, sessionCursor } from './cursor.js';
import { OPERATOR_AUDIT_ACTIONS } from './operators.audit.js';
import {
  COMMON_PASSWORD_CHECK,
  OPERATORS_AUDIT,
  OPERATORS_OPTIONS,
  PASSWORD_HASHER,
  type AuditEntry,
  type CommonPasswordCheck,
  type OperatorsAudit,
  type OperatorsOptions,
  type PasswordHasher,
} from './operators.tokens.js';
import { DEFAULT_LIMIT } from './validation.js';

type PermissionName = (typeof PERMISSION_KEYS)[number];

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
}

export interface Page<T> {
  readonly items: T[];
  readonly page: { readonly nextCursor?: string };
}

/** The verified caller as the database sees them now, under the lock. */
interface Caller {
  readonly id: string;
  readonly app: Principal['app'];
  readonly grants: EffectiveGrants;
  readonly isOwner: boolean;
}

interface Target {
  readonly row: OperatorRow;
  readonly grants: EffectiveGrants;
  readonly isOwner: boolean;
  readonly rows: readonly GrantRow[];
}

const problem = (status: number, code: string, detail: string): ProblemException =>
  new ProblemException(status, code, detail);

const staleVersion = (): ProblemException =>
  problem(409, 'stale_version', 'The record was changed by someone else. Reload it and try again.');

const keysOf = (row: GrantRow | SetRow): readonly string[] =>
  row.systemKey === 'owner' ? PERMISSION_KEYS : row.permissions;

const grantsOfRows = (rows: readonly GrantRow[]): EffectiveGrants =>
  effectiveGrants(rows.map((r) => ({ permissions: keysOf(r), branchId: r.branchId })));

const hasOwnerForAllBranches = (rows: readonly GrantRow[]): boolean =>
  rows.some((r) => r.systemKey === 'owner' && r.branchId === null);

/** A database failure that has a meaning for the caller. Anything else is rethrown untouched. */
export function translateDatabaseError(err: unknown): unknown {
  if (err instanceof DatabaseQueryError) {
    if (err.code === '23505' && err.constraint === 'operators_username_lower_key') {
      return problem(409, 'username_taken', 'That username is already in use.');
    }
    if (err.code === '55P03') {
      return problem(409, 'operation_in_progress', 'Another change is in progress. Retry shortly.');
    }
  }
  return err;
}

/**
 * Operators, their sessions and their assignments (P1-17). Every method that changes something
 * runs in one transaction that first takes the security lock (see `lockSecurity`), then reads the
 * caller, the target and the counts again, and only then decides. Nothing read before the lock, and
 * nothing cached, is used for a decision. The audit entry is written in the same transaction.
 */
@Injectable()
export class OperatorsService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(OPERATORS_AUDIT) private readonly audit: OperatorsAudit,
    @Inject(PASSWORD_HASHER) private readonly hasher: PasswordHasher,
    @Inject(COMMON_PASSWORD_CHECK) private readonly isCommon: CommonPasswordCheck,
    @Inject(OPERATORS_OPTIONS) private readonly options: OperatorsOptions,
  ) {
    this.audit.register(...OPERATOR_AUDIT_ACTIONS);
  }

  // ------------------------------------------------------------------ reading

  async list(
    principal: Principal,
    query: { cursor?: string; limit?: number; status?: string; q?: string },
  ): Promise<Page<OperatorView>> {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const afterId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, idCursor).i;
    return this.read(async (tx) => {
      await this.loadCaller(tx, principal, 'operators.view');
      const rows = await repo.list(tx, {
        limit: limit + 1,
        ...(afterId === undefined ? {} : { afterId }),
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.q === undefined ? {} : { prefix: query.q }),
      });
      const page = rows.slice(0, limit);
      const views = await this.views(tx, page);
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

  /** For `operators.view`; the replay of an idempotent call reads with either permission. */
  async get(
    principal: Principal,
    id: string,
    permissions: readonly PermissionName[] = ['operators.view'],
  ): Promise<OperatorView> {
    return this.read(async (tx) => {
      await this.loadCaller(tx, principal, ...permissions);
      const row = await repo.find(tx, id);
      if (row === undefined) throw problem(404, 'not_found', 'Not found.');
      return (await this.views(tx, [row]))[0] as OperatorView;
    });
  }

  async listSessions(principal: Principal, id: string, query: { cursor?: string; limit?: number }) {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const after =
      query.cursor === undefined ? undefined : decodeCursor(query.cursor, sessionCursor);
    return this.read(async (tx) => {
      await this.loadCaller(tx, principal, 'operators.manage');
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

  async listPermissions(principal: Principal, query: { cursor?: string; limit?: number }) {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const offset = query.cursor === undefined ? 0 : decodeCursor(query.cursor, offsetCursor).o;
    await this.read((tx) => this.loadCaller(tx, principal, 'operators.view'));
    const items = PERMISSION_KEYS.slice(offset, offset + limit).map((key) => ({
      key,
      area: key.split('.')[0] ?? '',
    }));
    const next = offset + limit;
    return {
      items,
      page: next < PERMISSION_KEYS.length ? { nextCursor: encodeCursor({ o: next }) } : {},
    };
  }

  /** The read-only view of permission sets; creating, editing and deleting them is P1-18. */
  async listPermissionSets(principal: Principal, query: { cursor?: string; limit?: number }) {
    const limit = query.limit ?? DEFAULT_LIMIT;
    const afterId = query.cursor === undefined ? undefined : decodeCursor(query.cursor, idCursor).i;
    return this.read(async (tx) => {
      await this.loadCaller(tx, principal, 'operators.view');
      const rows = await repo.listSets(tx, {
        limit: limit + 1,
        ...(afterId === undefined ? {} : { afterId }),
      });
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map((s) => ({
          id: s.id,
          name: s.name,
          ...(s.systemKey === null ? {} : { systemKey: s.systemKey }),
          permissions: [...keysOf(s)],
          version: s.version,
        })),
        page:
          rows.length > limit && last !== undefined
            ? { nextCursor: encodeCursor({ i: last.id }) }
            : {},
      };
    });
  }

  // ------------------------------------------------------------------ passwords

  /**
   * Checks what does not depend on the target (length after NFKC, common passwords) and hashes.
   * Done before the transaction, so that hashing never runs while the security lock is held.
   * Throws 400 `validation_failed` with the code of the contract.
   */
  async hashTemporaryPassword(password: string): Promise<string> {
    this.assertPasswordAllowed(password, '', '');
    return this.hasher.hash(normalizePassword(password));
  }

  private assertPasswordAllowed(password: string, username: string, displayName: string): void {
    const issue = checkPassword(password, { username, displayName, isCommon: this.isCommon });
    if (issue !== null) {
      throw new ProblemException(400, 'validation_failed', 'One or more fields are not valid.', [
        { pointer: '/temporaryPassword', code: issue },
      ]);
    }
  }

  // ------------------------------------------------------------------ changing

  /** Creates an operator with no access. The caller supplied the hash (see `hashTemporaryPassword`). */
  async createIn(
    tx: Transaction,
    principal: Principal,
    input: {
      username: string;
      displayName: string;
      temporaryPassword: string;
      passwordHash: string;
    },
  ): Promise<string> {
    await repo.lockSecurity(tx);
    const caller = await this.loadCaller(tx, principal, 'operators.manage');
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
    await this.record(tx, caller, 'operator.created', id, undefined, {
      username: { new: created.username },
      displayName: { new: created.displayName },
      status: { new: created.status },
      ...(created.mustChangeBy === null ? {} : { mustChangeBy: { new: created.mustChangeBy } }),
    });
    return id;
  }

  /** Renaming follows the target rule, because renaming a stronger operator is spoofing (ADR 0017). */
  async update(
    principal: Principal,
    id: string,
    body: { version: number; displayName?: string },
  ): Promise<OperatorView> {
    return this.write(async (tx) => {
      await this.updateIn(tx, principal, id, body);
      return this.viewOf(tx, id);
    });
  }

  private async updateIn(
    tx: Transaction,
    principal: Principal,
    id: string,
    body: { version: number; displayName?: string },
  ): Promise<void> {
    await repo.lockSecurity(tx);
    const caller = await this.loadCaller(tx, principal, 'operators.manage');
    const target = await this.loadTarget(tx, id);
    this.authorizeOver(caller, target, { allowSelf: true });
    if (target.row.version !== body.version) throw staleVersion();
    if (body.displayName === undefined || body.displayName === target.row.displayName) return;
    await repo.rename(tx, id, body.displayName);
    await this.record(tx, caller, 'operator.updated', id, undefined, {
      displayName: { old: target.row.displayName, new: body.displayName },
    });
  }

  async resetPasswordIn(
    tx: Transaction,
    principal: Principal,
    id: string,
    input: { version: number; temporaryPassword: string; passwordHash: string },
  ): Promise<string> {
    await repo.lockSecurity(tx);
    const caller = await this.loadCaller(tx, principal, 'operators.manage');
    const target = await this.loadTarget(tx, id);
    this.authorizeOver(caller, target, { allowSelf: false });
    if (target.row.version !== input.version) throw staleVersion();
    this.assertPasswordAllowed(
      input.temporaryPassword,
      target.row.username,
      target.row.displayName,
    );
    const live = await repo.countActiveSessions(tx, id);
    // The trigger ends every session and raises auth_version. No keep_session is set.
    await repo.setTemporaryPassword(
      tx,
      id,
      input.passwordHash,
      this.options.temporaryPasswordHours,
    );
    const after = (await repo.find(tx, id)) as OperatorRow;
    await this.record(tx, caller, 'operator.password_reset', id, undefined, {
      credentialChanged: { new: true },
      ...(after.mustChangeBy === null ? {} : { mustChangeBy: { new: after.mustChangeBy } }),
      sessionsRevokedCount: { new: live },
    });
    return id;
  }

  async disableIn(
    tx: Transaction,
    principal: Principal,
    id: string,
    input: { version: number; reason: string },
  ): Promise<string> {
    await repo.lockSecurity(tx);
    const caller = await this.loadCaller(tx, principal, 'operators.manage');
    const target = await this.loadTarget(tx, id);
    this.authorizeOver(caller, target, { allowSelf: false });
    if (target.row.version !== input.version) throw staleVersion();
    if (target.row.status === 'disabled') {
      throw problem(409, 'operator_already_disabled', 'The operator is already disabled.');
    }
    await this.assertNotLastOwner(tx, target);
    const live = await repo.countActiveSessions(tx, id);
    // The trigger revokes every session and raises auth_version.
    await repo.disable(tx, id);
    await this.record(tx, caller, 'operator.disabled', id, input.reason, {
      status: { old: 'active', new: 'disabled' },
      sessionsRevokedCount: { new: live },
    });
    return id;
  }

  async enableIn(
    tx: Transaction,
    principal: Principal,
    id: string,
    input: { version: number; reason: string },
  ): Promise<string> {
    await repo.lockSecurity(tx);
    const caller = await this.loadCaller(tx, principal, 'operators.manage');
    const target = await this.loadTarget(tx, id);
    this.authorizeOver(caller, target, { allowSelf: false });
    if (target.row.version !== input.version) throw staleVersion();
    if (target.row.status === 'active') {
      throw problem(409, 'operator_not_disabled', 'The operator is not disabled.');
    }
    await repo.enable(tx, id);
    await this.record(tx, caller, 'operator.enabled', id, input.reason, {
      status: { old: 'disabled', new: 'active' },
    });
    return id;
  }

  async revokeSessions(principal: Principal, id: string): Promise<void> {
    await this.write(async (tx) => {
      await repo.lockSecurity(tx);
      const caller = await this.loadCaller(tx, principal, 'operators.manage');
      const target = await this.loadTarget(tx, id);
      this.authorizeOver(caller, target, { allowSelf: true });
      const revoked = await repo.revokeSessions(tx, id, 'revoked_by_operator');
      await this.record(tx, caller, 'operator_session.revoked_all', id, undefined, {
        sessionsRevokedCount: { new: revoked },
      });
    });
  }

  async replaceAssignments(
    principal: Principal,
    id: string,
    body: {
      version: number;
      assignments: readonly { permissionSetId: string; branchId?: string | undefined }[];
    },
  ): Promise<OperatorView> {
    return this.write(async (tx) => {
      await this.replaceAssignmentsIn(tx, principal, id, body);
      return this.viewOf(tx, id);
    });
  }

  private async replaceAssignmentsIn(
    tx: Transaction,
    principal: Principal,
    id: string,
    body: {
      version: number;
      assignments: readonly { permissionSetId: string; branchId?: string | undefined }[];
    },
  ): Promise<void> {
    await repo.lockSecurity(tx);
    const caller = await this.loadCaller(tx, principal, 'operators.manage');
    const target = await this.loadTarget(tx, id);
    this.authorizeOver(caller, target, { allowSelf: false });
    if (target.row.version !== body.version) throw staleVersion();

    const wanted = body.assignments.map((a, index) => ({
      index,
      permissionSetId: a.permissionSetId,
      branchId: a.branchId ?? null,
    }));
    const current = await repo.assignmentsOf(tx, [id]);
    const diff = diffAssignments(current, wanted);

    const setIds = [...new Set([...wanted, ...current].map((a) => a.permissionSetId))];
    const sets = new Map((await repo.setsByIds(tx, setIds)).map((s) => [s.id, s]));
    const branchIds = [
      ...new Set(wanted.flatMap((a) => (a.branchId === null ? [] : [a.branchId]))),
    ];
    const branches = new Map((await repo.branchesByIds(tx, branchIds)).map((b) => [b.id, b]));

    const invalid: FieldProblem[] = [];
    const seen = new Set<string>();
    for (const a of wanted) {
      const key = `${a.permissionSetId}@${a.branchId ?? 'all'}`;
      if (seen.has(key)) {
        invalid.push({ pointer: `/assignments/${a.index}`, code: 'invalid_value' });
        continue;
      }
      seen.add(key);
      const set = sets.get(a.permissionSetId);
      if (set === undefined) {
        invalid.push({ pointer: `/assignments/${a.index}/permissionSetId`, code: 'invalid_value' });
      }
      if (a.branchId !== null && !branches.has(a.branchId)) {
        invalid.push({ pointer: `/assignments/${a.index}/branchId`, code: 'invalid_value' });
      }
    }
    for (const a of diff.added) {
      const set = sets.get(a.permissionSetId);
      if (set === undefined || a.branchId === null) continue;
      const branch = branches.get(a.branchId);
      const orgLevel = set.systemKey === 'owner' || set.permissions.some(isOrganizationLevel);
      // An archived branch grants nothing and takes no new assignment (ADR 0017).
      if (branch !== undefined && (branch.status !== 'active' || orgLevel)) {
        invalid.push({ pointer: `/assignments/${a.index}/branchId`, code: 'invalid_value' });
      }
    }
    if (invalid.length > 0) {
      throw new ProblemException(
        400,
        'validation_failed',
        'One or more fields are not valid.',
        invalid,
      );
    }

    // No privilege escalation: the caller can only give what they hold, where they hold it, and
    // can only take away what they could have given.
    const grantable = (a: { permissionSetId: string; branchId: string | null }): boolean => {
      const set = sets.get(a.permissionSetId) as SetRow;
      if (set.systemKey === 'owner' && !caller.isOwner) return false;
      return canGrant(caller.grants, keysOf(set), a.branchId);
    };
    if (![...diff.added, ...diff.removed].every(grantable)) {
      throw problem(
        403,
        'cannot_grant_permission',
        'You cannot grant or remove a permission you do not hold.',
      );
    }

    const ownerSet = [...sets.values()].find((s) => s.systemKey === 'owner');
    const hadOwner = current.some((a) => a.permissionSetId === ownerSet?.id && a.branchId === null);
    const keepsOwner = wanted.some(
      (a) => a.permissionSetId === ownerSet?.id && a.branchId === null,
    );
    if (hadOwner && !keepsOwner) await this.assertNotLastOwner(tx, target);

    if (diff.added.length === 0 && diff.removed.length === 0) return;
    await repo.deleteAssignments(
      tx,
      diff.removed.map((a) => a.id),
    );
    await repo.insertAssignments(tx, id, diff.added);
    await repo.touchForAssignments(tx, id);

    // Mobile sessions end when mobile.use is gone (ADR 0017); other sessions keep going and
    // pick up the new permissions through auth_version.
    const now = grantsOfRows(await repo.grantsOf(tx, id)).get('mobile.use');
    const keepsMobile = now !== undefined && (now.all || now.branches.size > 0);
    const revoked = keepsMobile
      ? 0
      : await repo.revokeSessions(tx, id, 'permission_revoked', 'manager_mobile');

    const describe = (rows: readonly { permissionSetId: string; branchId: string | null }[]) =>
      rows.map((a) => `${a.permissionSetId}@${a.branchId ?? 'all'}`).join(',');
    await this.record(tx, caller, 'operator.assignments_replaced', id, undefined, {
      addedCount: { new: diff.added.length },
      removedCount: { new: diff.removed.length },
      ...(diff.added.length === 0 ? {} : { added: { new: describe(diff.added) } }),
      ...(diff.removed.length === 0 ? {} : { removed: { old: describe(diff.removed) } }),
      sessionsRevokedCount: { new: revoked },
    });
  }

  // ------------------------------------------------------------------ rules

  /**
   * The caller as the database says they are now. Dead or disabled callers and callers who must
   * change their password are refused, and so is one who lacks every named permission for all
   * branches (operators are organization-level: ADR 0017). This repeats the guard on purpose: the
   * guard runs before the lock, this runs under it.
   */
  private async loadCaller(
    tx: Transaction,
    principal: Principal,
    ...permissions: PermissionName[]
  ): Promise<Caller> {
    const row = await repo.find(tx, principal.operatorId);
    if (row === undefined || row.status !== 'active') {
      throw problem(401, 'unauthenticated', 'Authentication required.');
    }
    if (row.mustChangePassword) {
      throw problem(403, 'password_change_required', 'You must change your password first.');
    }
    const rows = await repo.grantsOf(tx, row.id);
    const grants = grantsOfRows(rows);
    if (!permissions.some((p) => holdsEverywhere(grants, p))) {
      throw problem(403, 'forbidden', 'You do not have permission to do this.');
    }
    return { id: row.id, app: principal.app, grants, isOwner: hasOwnerForAllBranches(rows) };
  }

  private async loadTarget(tx: Transaction, id: string): Promise<Target> {
    const row = await repo.find(tx, id, true);
    if (row === undefined) throw problem(404, 'not_found', 'Not found.');
    const rows = await repo.grantsOf(tx, id);
    return { row, grants: grantsOfRows(rows), isOwner: hasOwnerForAllBranches(rows), rows };
  }

  /**
   * The target rule (ADR 0017): not yourself (where the endpoint says so), an owner only by an
   * owner, and only an operator whose permissions, in every branch, you hold yourself.
   */
  private authorizeOver(caller: Caller, target: Target, options: { allowSelf: boolean }): void {
    if (caller.id === target.row.id) {
      if (options.allowSelf) return;
      throw problem(403, 'cannot_modify_self', 'You cannot do this to your own account.');
    }
    if (target.isOwner && !caller.isOwner) {
      throw problem(403, 'owner_required', 'Only an owner can do this to an owner.');
    }
    if (firstUncovered(caller.grants, target.grants) !== undefined) {
      throw problem(
        403,
        'target_outranks_caller',
        'That operator holds permissions that you do not.',
      );
    }
  }

  /** One owner must always remain: an active operator with the Owner set for all branches. */
  private async assertNotLastOwner(tx: Transaction, target: Target): Promise<void> {
    if (!target.isOwner || target.row.status !== 'active') return;
    if ((await repo.countActiveOwnersExcept(tx, target.row.id)) === 0) {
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
    caller: Caller,
    action: string,
    entityId: string,
    reason: string | undefined,
    changes: AuditEntry['changes'],
  ): Promise<void> {
    await this.audit.record(tx, {
      action,
      entity: { type: 'operator', id: entityId },
      actor: { type: 'operator', id: caller.id },
      app: caller.app,
      ...(reason === undefined ? {} : { reason }),
      ...(changes === undefined ? {} : { changes }),
    });
  }

  /** The answer to a change is read in the transaction of the change: what was written, nothing later. */
  private async viewOf(tx: Transaction, id: string): Promise<OperatorView> {
    const row = (await repo.find(tx, id)) as OperatorRow;
    return (await this.views(tx, [row]))[0] as OperatorView;
  }

  private async views(tx: Transaction, rows: readonly OperatorRow[]): Promise<OperatorView[]> {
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
      throw translateDatabaseError(err);
    }
  }

  private async write<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    try {
      return await this.database.withTransaction({ isolation: 'read committed' }, work);
    } catch (err) {
      throw translateDatabaseError(err);
    }
  }
}
