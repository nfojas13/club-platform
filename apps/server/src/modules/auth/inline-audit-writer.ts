import { Injectable } from '@nestjs/common';
import { authRepository } from '../../db/auth-repository.js';
import type { Transaction } from '../../db/index.js';
import {
  AUTH_AUDIT_ACTIONS,
  type AuditEntry,
  type AuditPort,
  type FieldSpec,
} from './audit-port.js';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function accepts(spec: FieldSpec, value: unknown): boolean {
  if (value === null) return true;
  switch (spec.type) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'uuid':
      return typeof value === 'string' && UUID.test(value);
    case 'enum':
      return typeof value === 'string' && spec.values.includes(value);
    case 'string':
      return (
        typeof value === 'string' && value.length <= spec.maxLength && !value.includes('\u0000')
      );
  }
}

/**
 * TEMPORARY, until P1-11 (AuditService) is merged: writes the row directly with the same allow-list
 * rule (fields not listed are dropped, bad values refused). The database CHECK on `changes` still
 * applies. Delete this file after the merge; see `audit-port.ts`.
 */
@Injectable()
export class InlineAuditWriter implements AuditPort {
  async record(tx: Transaction, entry: AuditEntry): Promise<void> {
    const definition = AUTH_AUDIT_ACTIONS.find((a) => a.action === entry.action);
    if (definition === undefined || definition.entityType !== entry.entity.type) {
      throw new Error('audit action is not registered');
    }
    const changes: Record<string, unknown> = {};
    for (const [field, spec] of Object.entries(definition.fields)) {
      const change = entry.changes?.[field];
      if (change === undefined) continue;
      for (const side of ['old', 'new'] as const) {
        const value = change[side];
        if (value !== undefined && !accepts(spec, value)) {
          throw new Error(`audit field ${field} has an invalid value`);
        }
      }
      changes[field] = change;
    }
    await authRepository.insertAuditRow(tx, {
      actorType: entry.actor.type,
      actorId: entry.actor.id ?? null,
      action: entry.action,
      entityType: entry.entity.type,
      entityId: entry.entity.id,
      app: entry.app,
      changes,
      reason: entry.reason ?? null,
    });
  }
}
