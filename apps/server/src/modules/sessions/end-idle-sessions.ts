import type { Transaction } from '../../db/index.js';
import { sessionRepository } from '../../db/session-repository.js';
import type { SessionAuditPort } from './sessions.tokens.js';

/**
 * Ends the idle-expired sessions of the scope (ADR 0021) in the caller's transaction, with one
 * audit entry for each session this call ended. Used by `SessionService` and by the owner
 * recovery command, which has no Nest application.
 */
export async function endIdleSessionsIn(
  tx: Transaction,
  audit: SessionAuditPort,
  scope: { readonly sessionId?: string; readonly operatorId?: string },
): Promise<void> {
  for (const id of await sessionRepository.endIdle(tx, scope)) {
    await audit.record(tx, {
      action: 'operator_session.revoked',
      entity: { type: 'operator_session', id },
      actor: { type: 'system' },
      app: 'server',
      reason: 'idle_timeout',
    });
  }
}
