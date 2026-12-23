import { Inject, Injectable } from '@nestjs/common';
import type { Transaction } from '../../db/index.js';
import { AuditContexts, AuditService, SystemActor } from '../audit/index.js';
import type { AuditActionDefinition } from '../audit/index.js';
import type {
  AccessTokenIssuer,
  AccessTokenSubject,
  IssuedAccessToken,
  SessionAuditEntry,
  SessionAuditPort,
} from '../sessions/index.js';
import { AccessTokenService } from './access-token.js';
import type { AuthClock } from './auth.tokens.js';

/**
 * What the sessions module (P1-15) needs from the auth module: the signer of its access tokens and
 * the writer of its audit entries. The auth module owns both, so that there is one key, one claim
 * format and one place that makes an audit context.
 */

/** Signs the access token of a refresh with the same service, key and claims as login. */
export class AccessTokenIssuerAdapter implements AccessTokenIssuer {
  constructor(
    private readonly tokens: AccessTokenService,
    private readonly clock: AuthClock,
  ) {}

  issue(subject: AccessTokenSubject): Promise<IssuedAccessToken> {
    const signed = this.tokens.sign(
      {
        sub: subject.operatorId,
        sid: subject.sessionId,
        av: subject.authVersion,
        ...(subject.passwordChangeOnly ? { scp: 'password_change' as const } : {}),
      },
      this.clock(),
    );
    return Promise.resolve({ token: signed.token, expiresAt: signed.expiresAt });
  }
}

/**
 * Session events go through the audit service of P1-11. An operator entry names the operator who
 * was verified by the caller (the permission guard, or the refresh token); a security event nobody
 * caused is made by the system.
 */
@Injectable()
export class SessionAuditWriter implements SessionAuditPort {
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  record(tx: Transaction, entry: SessionAuditEntry) {
    const context =
      entry.actor.type === 'operator'
        ? AuditContexts.forPrincipal({
            actorType: 'operator',
            actorId: entry.actor.id,
            app: entry.app,
          })
        : SystemActor.for('auth.session');
    return this.audit.record(tx, context, {
      action: entry.action,
      entity: entry.entity,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      ...(entry.changes === undefined ? {} : { changes: entry.changes }),
    });
  }
}

/** Allow-lists of the session actions. No field holds a token, a hash or a cookie. */
export const SESSION_AUDIT_ACTIONS: readonly AuditActionDefinition[] = [
  {
    action: 'operator_session.refreshed',
    entityType: 'operator_session',
    fields: { graceUsed: { type: 'boolean' } },
  },
  {
    action: 'operator_session.refresh_reuse_detected',
    entityType: 'operator_session',
    fields: { operatorId: { type: 'uuid' } },
  },
  { action: 'operator_session.signed_out', entityType: 'operator_session', fields: {} },
  { action: 'operator_session.revoked', entityType: 'operator_session', fields: {} },
  {
    action: 'operator_session.revoked_all',
    entityType: 'operator_session',
    fields: { sessionsRevokedCount: { type: 'integer' } },
  },
];
