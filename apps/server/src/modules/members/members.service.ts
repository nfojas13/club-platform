import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { PermissionKey } from '@club/contracts';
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
  type UserTextField,
} from '../../db/index.js';
import { memberRepository as repo, type CustomerRow } from '../../db/member-repository.js';
import { operatorAdminRepository } from '../../db/operator-admin-repository.js';
import { AuditService, type FieldChange } from '../audit/index.js';
import {
  MIN_MEMBER_PASSWORD_LENGTH,
  PasswordHasher,
  QueueFullError,
  RateLimitedError,
} from '../auth/index.js';
import {
  DEFAULT_LIMIT,
  checkTemporaryPassword,
  decodeCursor,
  encodeCursor,
  idCursor,
  loadActor,
  type Actor,
  type CallerRef,
} from '../operators/index.js';
import { MEMBER_AUDIT_ACTIONS } from './members.audit.js';

export interface CustomerView {
  readonly id: string;
  readonly kind: 'member' | 'guest';
  readonly username?: string;
  readonly displayName: string;
  readonly status: 'active' | 'disabled';
  readonly mustChangePassword: boolean;
  readonly consentAt?: string;
  readonly homeBranchId: string;
  readonly createdAt: string;
  readonly version: number;
}

const MANAGE: PermissionKey = 'customers.manage';
const ROUTE = '/api/v1/customers';

const problem = (status: number, code: string, detail: string): ProblemException =>
  new ProblemException(status, code, detail);

const invalidField = (pointer: string, code: string): ProblemException =>
  new ProblemException(400, ProblemCodes.validationFailed, 'One or more fields are not valid.', [
    { pointer, code },
  ]);

const notFound = () => problem(404, ProblemCodes.notFound, 'Not found.');
const staleVersion = () =>
  problem(409, 'stale_version', 'The record was changed by someone else. Reload it and try again.');
const usernameTaken = () => problem(409, 'username_taken', 'That username is already in use.');

function translate(err: unknown): unknown {
  if (err instanceof DatabaseQueryError) {
    if (err.code === '23505' && err.constraint === 'customers_username_lower_key') {
      return usernameTaken();
    }
    if (err.code === '23514' && err.constraint?.startsWith('customers_display_name') === true) {
      return invalidField('/displayName', 'invalid_value');
    }
    if (err.code === '55P03') {
      return problem(409, 'operation_in_progress', 'Another change is in progress. Retry shortly.');
    }
  }
  return err;
}

const view = (row: CustomerRow): CustomerView => ({
  id: row.id,
  kind: row.kind,
  ...(row.username === null ? {} : { username: row.username }),
  displayName: row.displayName,
  status: row.status,
  mustChangePassword: row.mustChangePassword,
  ...(row.consentAt === null ? {} : { consentAt: row.consentAt }),
  homeBranchId: row.homeBranchId,
  createdAt: row.createdAt,
  version: row.version,
});

/** A member at the version the caller read. A guest is not a member: 404. */
function memberAt(row: CustomerRow | undefined, version: number): CustomerRow {
  if (row?.kind !== 'member') throw notFound();
  if (row.version !== version) throw staleVersion();
  return row;
}

const keyedCall = (
  key: string,
  id: string,
  action: 'reset-password' | 'disable' | 'enable',
  body: unknown,
): KeyedCall => ({
  key,
  routeTemplate: `${ROUTE}/:customerId/${action}`,
  params: { customerId: id },
  body,
  status: 200,
});

interface KeyedCall {
  readonly key: string;
  readonly routeTemplate: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly status: number;
}

/**
 * Members (P2-09). Members belong to the whole club (ADR 0027): `customers.view` or
 * `customers.manage` held in any branch reaches every member; creating needs it in the home branch.
 * Every change runs in one READ COMMITTED transaction that reads the caller again under FOR SHARE
 * locks, then locks the member row, and writes its audit entry there. No method returns or records a
 * password or its hash.
 */
@Injectable()
export class MembersService implements OnModuleInit {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(PermissionService) private readonly permissions: PermissionService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(PasswordHasher) private readonly hasher: PasswordHasher,
    @Inject(IdempotencyService) private readonly idempotency: IdempotencyService,
    @Inject(IdempotencyHasher) private readonly requestHasher: IdempotencyHasher,
  ) {}

  onModuleInit(): void {
    this.audit.registry.register(...MEMBER_AUDIT_ACTIONS);
  }

  // Reads are decided by the permission guard; they change nothing, so they take no lock.

  async list(query: { cursor?: string; limit?: number; status?: string; q?: string }) {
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
      const last = page[page.length - 1];
      return {
        items: page.map(view),
        page:
          rows.length > limit && last !== undefined
            ? { nextCursor: encodeCursor({ i: last.id }) }
            : {},
      };
    });
  }

  /** A member or a guest of any branch. */
  async get(id: string): Promise<CustomerView> {
    return this.read(async (tx) => {
      const row = await repo.find(tx, id);
      if (row === undefined) throw notFound();
      return view(row);
    });
  }

  /** Once per (caller, key): a replay gets the first answer, whatever happened to the member since. */
  async create(
    caller: CallerRef,
    key: string,
    body: {
      username: string;
      displayName: string;
      temporaryPassword: string;
      consent: true;
      homeBranchId: string;
    },
  ): Promise<CustomerView> {
    const { username, displayName, homeBranchId } = body;
    this.assertPasswordAllowed(body.temporaryPassword, username, displayName);
    const call = { key, routeTemplate: ROUTE, body, status: 201 };
    const passwordHash = await this.hashUnlessStored(
      caller,
      call,
      body.temporaryPassword,
      async (tx) => {
        if (await repo.usernameTaken(tx, username)) throw usernameTaken();
      },
    );
    const outcome = await this.once(
      caller,
      call,
      async (tx) => {
        const actor = await this.begin(tx, caller);
        if (!actor.snapshot.has(MANAGE, homeBranchId)) throw notFound();
        // FOR SHARE, so that an archive cannot commit between this check and the insert.
        const [branch] = await operatorAdminRepository.lockBranches(tx, [homeBranchId]);
        if (branch?.status !== 'active') throw invalidField('/homeBranchId', 'invalid_value');
        if (await repo.usernameTaken(tx, username)) throw usernameTaken();
        const id = uuidv7(Date.now());
        await repo.insertMember(tx, {
          id,
          homeBranchId,
          username,
          displayName,
          // Undefined only when a stored key was purged between the look-up and now.
          passwordHash: passwordHash ?? (await this.hashPassword(body.temporaryPassword)),
        });
        const created = (await repo.find(tx, id)) as CustomerRow;
        await this.record(tx, actor, 'customer.created', created, undefined, {
          username: { new: username },
          displayName: { new: displayName },
          status: { new: created.status },
          consentAt: { new: created.consentAt },
        });
        return { ...view(created) };
      },
      ['username', 'displayName'],
    );
    return outcome.body as unknown as CustomerView;
  }

  async update(
    caller: CallerRef,
    id: string,
    body: { version: number; displayName: string },
  ): Promise<CustomerView> {
    return this.write(async (tx) => {
      const actor = await this.begin(tx, caller);
      const member = await this.loadMember(tx, id, body.version);
      if (body.displayName !== member.displayName) {
        await repo.rename(tx, member.id, body.displayName);
        await this.record(tx, actor, 'customer.updated', member, undefined, {
          displayName: { old: member.displayName, new: body.displayName },
        });
      }
      return view((await repo.find(tx, member.id)) as CustomerRow);
    });
  }

  /** Also ends the member's open session, in the same transaction (ADR 0027). */
  /** Also ends the member's open session, in the same transaction (ADR 0027). */
  async resetPassword(
    caller: CallerRef,
    key: string,
    id: string,
    body: { version: number; temporaryPassword: string },
  ): Promise<CustomerView> {
    this.assertPasswordAllowed(body.temporaryPassword, '', '');
    const check = (member: CustomerRow) =>
      this.assertPasswordAllowed(body.temporaryPassword, member.username ?? '', member.displayName);
    const passwordHash = await this.hashUnlessStored(
      caller,
      keyedCall(key, id, 'reset-password', body),
      body.temporaryPassword,
      async (tx) => check(memberAt(await repo.find(tx, id), body.version)),
    );
    return this.change(caller, key, id, 'reset-password', body, async (tx, actor, member) => {
      // Again under the lock: the member may have changed since the first look.
      check(member);
      await repo.setTemporaryPassword(
        tx,
        member.id,
        passwordHash ?? (await this.hashPassword(body.temporaryPassword)),
      );
      await this.record(tx, actor, 'customer.password_reset', member, undefined, {
        credentialChanged: { new: true },
        ...(await this.endSession(tx, member.id, 'password_reset')),
      });
    });
  }

  /** Disabling ends the member's session, in the same transaction. */
  disable(
    caller: CallerRef,
    key: string,
    id: string,
    body: { version: number; reason: string },
  ): Promise<CustomerView> {
    return this.change(caller, key, id, 'disable', body, async (tx, actor, member) => {
      if (member.status === 'disabled') {
        throw problem(409, 'member_disabled', 'The member is already disabled.');
      }
      await repo.setStatus(tx, member.id, 'disabled');
      await this.record(tx, actor, 'customer.disabled', member, body.reason, {
        status: { old: 'active', new: 'disabled' },
        ...(await this.endSession(tx, member.id, 'member_disabled')),
      });
    });
  }

  enable(
    caller: CallerRef,
    key: string,
    id: string,
    body: { version: number; reason: string },
  ): Promise<CustomerView> {
    return this.change(caller, key, id, 'enable', body, async (tx, actor, member) => {
      if (member.status === 'active') {
        throw problem(409, 'member_not_disabled', 'The member is not disabled.');
      }
      await repo.setStatus(tx, member.id, 'active');
      await this.record(tx, actor, 'customer.enabled', member, body.reason, {
        status: { old: 'disabled', new: 'active' },
      });
    });
  }

  // ------------------------------------------------------------------ plumbing

  /**
   * A keyed change of one member, once per (caller, key). Only the member id is stored; the answer,
   * on a replay too, is the member as they are now, so it never hands out a stale `version`.
   */
  private async change(
    caller: CallerRef,
    key: string,
    id: string,
    action: 'reset-password' | 'disable' | 'enable',
    body: { version: number },
    apply: (tx: Transaction, actor: Actor, member: CustomerRow) => Promise<void>,
  ): Promise<CustomerView> {
    await this.once(caller, keyedCall(key, id, action, body), async (tx) => {
      const actor = await this.begin(tx, caller);
      const member = await this.loadMember(tx, id, body.version);
      await apply(tx, actor, member);
      return { customerId: member.id };
    });
    return this.get(id);
  }

  private async once(
    caller: CallerRef,
    call: KeyedCall,
    operation: (tx: Transaction) => Promise<JsonValue>,
    userText: readonly UserTextField[] = [],
  ) {
    const identity = this.identify(caller, call);
    try {
      return await this.idempotency.run(identity, async (tx) => ({
        status: call.status,
        body: await operation(tx),
        userText,
      }));
    } catch (err) {
      throw translate(err);
    }
  }

  private identify(caller: CallerRef, call: KeyedCall) {
    const scope = idempotencyScope({
      actor: { type: 'operator', id: caller.operatorId },
      method: 'POST',
      routeTemplate: call.routeTemplate,
      ...(call.params === undefined ? {} : { params: call.params }),
    });
    const requestHash = this.requestHasher.hash({ scope, body: call.body });
    return { scope, key: call.key, requestHash };
  }

  /**
   * The cheap refusals before the costly hash: `check` runs, and the password is hashed, only when
   * nothing is stored for this key. A repeat of a success must get its stored answer, not be refused
   * by what it did itself, so the look-up and the check share one snapshot. Undefined when something
   * is stored: `once` then replays it or refuses the reused key, without a hash.
   */
  private async hashUnlessStored(
    caller: CallerRef,
    call: KeyedCall,
    password: string,
    check: (tx: Transaction) => Promise<void>,
  ): Promise<string | undefined> {
    const identity = this.identify(caller, call);
    const stored = await this.database.withTransaction(
      { isolation: 'repeatable read', readOnly: true },
      async (tx) => {
        const match = await this.idempotency.lookupIn(tx, identity);
        if (match === 'none') await check(tx);
        return match;
      },
    );
    return stored === 'none' ? this.hashPassword(password) : undefined;
  }

  /** Ends the member's open session, if any, and says so for the audit entry. */
  private async endSession(
    tx: Transaction,
    customerId: string,
    reason: 'member_disabled' | 'password_reset',
  ): Promise<Record<string, FieldChange>> {
    const ended = await repo.endOpenSessions(tx, customerId, reason, () => uuidv7(Date.now()));
    const [sessionId] = ended;
    return {
      endedSessionsCount: { new: ended.length },
      ...(sessionId === undefined ? {} : { endedSessionId: { new: sessionId } }),
    };
  }

  /** The caller as they are now; `customers.manage` in any branch (ADR 0027). */
  private async begin(tx: Transaction, caller: CallerRef): Promise<Actor> {
    const actor = await loadActor(tx, this.permissions, caller);
    if (!actor.snapshot.holdsAnywhere(MANAGE)) {
      throw problem(403, ProblemCodes.forbidden, 'You do not have permission to do this.');
    }
    return actor;
  }

  /** A member, locked, at the version the caller read. A guest is not a member: 404. */
  private async loadMember(tx: Transaction, id: string, version: number): Promise<CustomerRow> {
    return memberAt(await repo.lock(tx, id), version);
  }

  private assertPasswordAllowed(password: string, username: string, displayName: string): void {
    const issue = checkTemporaryPassword(
      password,
      { username, displayName },
      MIN_MEMBER_PASSWORD_LENGTH,
    );
    if (issue !== undefined) throw invalidField('/temporaryPassword', issue);
  }

  private async hashPassword(password: string): Promise<string> {
    try {
      // A lane of its own: many of these must not make operators wait to sign in.
      return await this.hasher.hashAdministrative(password);
    } catch (err) {
      if (err instanceof QueueFullError) throw new RateLimitedError(1);
      throw err;
    }
  }

  private async record(
    tx: Transaction,
    actor: Actor,
    action: string,
    member: CustomerRow,
    reason: string | undefined,
    changes: Readonly<Record<string, FieldChange>>,
  ): Promise<void> {
    const held = actor.snapshot.branchesFor(MANAGE);
    await this.audit.record(tx, actor.audit, {
      action,
      entity: { type: 'customer', id: member.id },
      branchId: member.homeBranchId,
      ...(reason === undefined ? {} : { reason }),
      changes: { ...changes, actorBranchIds: { new: held.all ? [] : [...held.branchIds].sort() } },
    });
  }

  private async read<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.database.withTransaction({ isolation: 'read committed', readOnly: true }, work);
  }

  private async write<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    try {
      return await this.database.withTransaction({ isolation: 'read committed' }, work);
    } catch (err) {
      throw translate(err);
    }
  }
}
