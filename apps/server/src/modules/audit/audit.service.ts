import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import { LOGGER } from '../../common/tokens.js';
import { uuidv7 } from '../../common/uuid7.js';
import {
  Database,
  isLiveTransaction,
  poisonTransaction,
  type Transaction,
} from '../../db/index.js';
import { auditRepository } from '../../db/audit-repository.js';
import { notFound } from '../../common/errors/problem.js';
import { AuditActionRegistry } from './audit-actions.js';
import { buildChanges, isStorableText, type FieldChange } from './audit-changes.js';
import { AuditRecordError } from './audit-errors.js';
import { decodeCursor, encodeCursor } from './audit-cursor.js';
import { isIssuedContext, type AuditContext } from './audit-context.js';
import { UUID_PATTERN } from './audit-patterns.js';
import { containsSecret } from './audit-text.js';
import { AUDIT_CLOCK, type AuditClock } from './audit.tokens.js';

export interface AuditEntryInput {
  /** Must be registered in the `AuditActionRegistry`, with its allow-list. */
  readonly action: string;
  readonly entity: { readonly type: string; readonly id: string };
  /**
   * The branch of the entity, read by the service from the row it changed, in the same
   * transaction. Never from the request.
   */
  readonly branchId?: string | null;
  /** 1 to 500 characters; the operator's reason where the endpoint asks for one. */
  readonly reason?: string | null;
  /**
   * Old and new value per field. Only fields on the action's allow-list are kept; the rest is
   * dropped. Pass the values you validated, never the raw request body.
   */
  readonly changes?: Readonly<Record<string, FieldChange>>;
}

export interface AuditRecorded {
  readonly id: string;
  readonly occurredAt: string;
}

/** Which branches the caller may read. `all` includes entries that belong to no branch. */
export type AuditScope = 'all' | { readonly branchIds: readonly string[] };

export interface AuditListQuery {
  readonly cursor?: string;
  readonly limit: number;
  readonly branchId?: string;
  readonly entityType?: string;
  readonly entityId?: string;
  readonly actorId?: string;
  readonly action?: string;
  readonly from?: string;
  readonly to?: string;
}

export interface AuditEntryView {
  readonly id: string;
  readonly actorType: string;
  readonly actorId?: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly branchId?: string;
  readonly app: string;
  readonly changes: Record<string, unknown>;
  readonly reason?: string;
  readonly occurredAt: string;
  /** The PC the action came from. */
  readonly deviceId?: string;
}

export interface AuditPageView {
  readonly items: AuditEntryView[];
  readonly page: { readonly nextCursor?: string };
}

/** `.123000Z` is shown as `.123Z`; the cursor keeps all six digits. */
const trimMicros = (value: string): string => value.replace(/000Z$/, 'Z');

@Injectable()
export class AuditService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(AuditActionRegistry) private readonly actions: AuditActionRegistry,
    @Inject(AUDIT_CLOCK) private readonly clock: AuditClock,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  /** Services add the allow-lists of their actions here, when their module starts. */
  get registry(): AuditActionRegistry {
    return this.actions;
  }

  /**
   * Writes one entry, for the actor of `context`, in the transaction of the change it describes. Call it inside the same
   * `Database.withTransaction` as the change, after the change succeeded: when either throws,
   * both roll back, so there is never a change without an entry or an entry without a change.
   * It throws `AuditRecordError` for an entry that cannot be kept (a bug in the caller), before
   * anything is sent to the database.
   */
  async record(
    tx: Transaction,
    context: AuditContext,
    entry: AuditEntryInput,
  ): Promise<AuditRecorded> {
    // Not a transaction of ours: there is nothing to poison, and the write must not happen.
    if (!isLiveTransaction(tx)) throw new AuditRecordError('invalid_transaction');
    try {
      return await this.#record(tx, context, entry);
    } catch (err) {
      // A service that catches this error must still not commit the change it was auditing.
      poisonTransaction(tx);
      throw err;
    }
  }

  async #record(
    tx: Transaction,
    context: AuditContext,
    entry: AuditEntryInput,
  ): Promise<AuditRecorded> {
    if (!isIssuedContext(context)) throw new AuditRecordError('invalid_context');
    const definition = this.actions.get(entry.action);
    if (definition === undefined) throw new AuditRecordError('unknown_action');
    if (entry.entity.type !== definition.entityType) {
      throw new AuditRecordError('entity_type_mismatch');
    }
    const entityId = uuid(entry.entity.id);
    const reason = entry.reason ?? null;
    if (
      reason !== null &&
      (typeof reason !== 'string' ||
        reason.length < 1 ||
        // Characters, as the contract and `char_length` count them, not UTF-16 units.
        [...reason].length > 500 ||
        !isStorableText(reason))
    ) {
      throw new AuditRecordError('invalid_reason');
    }
    // A reason is read by people and kept for good: a secret in it is refused, not stored and not
    // silently dropped, so that whoever typed it is told.
    if (reason !== null && containsSecret(reason)) throw new AuditRecordError('reason_not_allowed');
    const { changes, dropped } = buildChanges(definition, entry.changes);
    if (dropped > 0) {
      // Counts only: a dropped field's name may come from a request, and may be the secret itself.
      this.logger.warn({ action: entry.action, dropped }, 'audit fields not on the allow-list');
    }
    const occurredAt = this.clock();
    const id = uuidv7(occurredAt.getTime());
    await auditRepository.insert(tx, {
      id,
      actorType: context.actorType,
      actorId: context.actorId,
      action: entry.action,
      entityType: definition.entityType,
      entityId,
      branchId: optionalUuid(entry.branchId),
      app: context.app,
      deviceId: context.deviceId,
      changes,
      reason,
      occurredAt,
    });
    return { id, occurredAt: occurredAt.toISOString() };
  }

  /**
   * Whether the action is already recorded for this thing, read in the caller's transaction, for a
   * report that must be audited only once. The caller holds a lock that keeps a second one out.
   */
  async hasEntry(tx: Transaction, action: string, entityId: string): Promise<boolean> {
    const definition = this.actions.get(action);
    if (definition === undefined) throw new AuditRecordError('unknown_action');
    const rows = await auditRepository.search(tx, {
      entityType: definition.entityType,
      entityId: uuid(entityId),
      action,
      limit: 1,
    });
    return rows.length > 0;
  }

  /**
   * One page, newest first. `scope` is what the caller may read (decided by the permission check,
   * P1-16); no filter can widen it. A `branchId` outside the scope answers 404, as the contract says.
   */
  async list(query: AuditListQuery, scope: AuditScope): Promise<AuditPageView> {
    if (
      scope !== 'all' &&
      query.branchId !== undefined &&
      !scope.branchIds.includes(query.branchId)
    ) {
      throw notFound();
    }
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
    const rows = await this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      (tx) =>
        auditRepository.search(tx, {
          ...(query.actorId === undefined ? {} : { actorId: query.actorId }),
          ...(query.action === undefined ? {} : { action: query.action }),
          ...(query.entityType === undefined ? {} : { entityType: query.entityType }),
          ...(query.entityId === undefined ? {} : { entityId: query.entityId }),
          ...(query.branchId === undefined ? {} : { branchId: query.branchId }),
          ...(scope === 'all' ? {} : { branchIds: scope.branchIds }),
          ...(query.from === undefined ? {} : { from: query.from }),
          ...(query.to === undefined ? {} : { to: query.to }),
          ...(after === undefined ? {} : { after }),
          limit: query.limit + 1,
        }),
    );
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => ({
        id: row.id,
        actorType: row.actorType,
        ...(row.actorId === null ? {} : { actorId: row.actorId }),
        action: row.action,
        entityType: row.entityType,
        entityId: row.entityId,
        ...(row.branchId === null ? {} : { branchId: row.branchId }),
        app: row.app,
        changes: row.changes,
        ...(row.reason === null ? {} : { reason: row.reason }),
        occurredAt: trimMicros(row.occurredAt),
        ...(row.deviceId === null ? {} : { deviceId: row.deviceId }),
      })),
      page:
        rows.length > query.limit && last !== undefined
          ? { nextCursor: encodeCursor({ occurredAt: last.occurredAt, id: last.id }) }
          : {},
    };
  }
}

function uuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value))
    throw new AuditRecordError('invalid_id');
  return value;
}

function optionalUuid(value: string | null | undefined): string | null {
  return value === undefined || value === null ? null : uuid(value);
}
