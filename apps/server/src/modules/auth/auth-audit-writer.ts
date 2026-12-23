import { Inject, Injectable } from '@nestjs/common';
import type { Transaction } from '../../db/index.js';
import { AuditContexts, AuditService, SystemActor } from '../audit/index.js';
import type { AuditEntry, AuditPort } from './audit-port.js';

/**
 * Writes the audit entries of sign-in through the audit service of P1-11. This is the only place of
 * the auth module that makes an `AuditContext`: an operator entry names the operator who was
 * verified by the caller (the login service after the password check, the change-password service
 * after the guard); every other entry is made by the system, because nobody was signed in.
 */
@Injectable()
export class AuthAuditWriter implements AuditPort {
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  record(tx: Transaction, entry: AuditEntry) {
    const context =
      entry.actor.type === 'operator' && typeof entry.actor.id === 'string'
        ? AuditContexts.forPrincipal({
            actorType: 'operator',
            actorId: entry.actor.id,
            app: entry.app,
          })
        : SystemActor.for('auth.login');
    return this.audit.record(tx, context, {
      action: entry.action,
      entity: entry.entity,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      ...(entry.changes === undefined ? {} : { changes: entry.changes }),
    });
  }
}
