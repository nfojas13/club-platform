import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import { ProblemCodes, ProblemException, notFound } from '../../common/errors/problem.js';
import { LOGGER } from '../../common/tokens.js';
import { UNLOCK_IP, authRepository } from '../../db/auth-repository.js';
import type { Secret } from '../../common/secret.js';
import type { Transaction } from '../../db/index.js';
import { AUDIT_PORT, type AuditPort } from './audit-port.js';
import type { AuthConfig } from './auth.config.js';
import { AUTH_CONFIG } from './auth.tokens.js';
import { forbidden } from './auth-errors.js';
import { identifierHash, normalizeUsername } from './identifiers.js';

/**
 * RESTRICTED: forgets the failed logins of one name, for every address, by writing the marker row
 * of an unlock. It checks nobody and audits nothing: the caller (`UnlockService`, or the owner
 * recovery command of `src/setup`) does both, in the same transaction.
 */
export async function clearLoginThrottleIn(
  tx: Transaction,
  identifierKey: Secret,
  username: string,
): Promise<void> {
  await authRepository.recordAttempt(tx, {
    identifierHash: identifierHash(identifierKey, 'login', normalizeUsername(username)),
    ip: UNLOCK_IP,
    succeeded: true,
  });
}

/**
 * Lets an owner end the login throttle of one operator at once, for every address. The unlock is a
 * marker row in `login_attempts` (an application role cannot delete there): the counts start again
 * after it. It is audited as a state transition. It does not touch the limit per address across
 * usernames or the limit on change-password.
 */
@Injectable()
export class UnlockService {
  constructor(
    @Inject(AUTH_CONFIG) private readonly config: AuthConfig,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  /**
   * Writes in the caller's transaction. The API route (`OperatorsService.unlockLogin`) takes the
   * management lock and re-reads the actor under it first. The owner check is repeated here, so
   * that no other caller can skip it.
   */
  async unlockLoginIn(
    tx: Transaction,
    input: {
      actorOperatorId: string;
      targetOperatorId: string;
      reason: string;
      /** The app of the actor's session, for the audit entry. */
      app: 'manager_web' | 'manager_mobile';
    },
  ): Promise<void> {
    const reason = input.reason.trim();
    if (reason.length < 1 || reason.length > 500) {
      throw new ProblemException(400, ProblemCodes.validationFailed, 'A reason is required.', [
        { pointer: '/reason', code: reason.length < 1 ? 'required' : 'too_big' },
      ]);
    }
    const actor = await authRepository.findOperatorById(tx, input.actorOperatorId);
    if (
      actor === undefined ||
      actor.status !== 'active' ||
      !(await authRepository.holdsOwnerSet(tx, actor.id))
    ) {
      throw forbidden('owner_required');
    }
    const target = await authRepository.findOperatorById(tx, input.targetOperatorId);
    if (target === undefined) throw notFound();
    // Canonical row ids. A stolen owner session must not clear its own owner's counters.
    if (target.id === actor.id) throw forbidden('cannot_modify_self');
    await clearLoginThrottleIn(tx, this.config.identifierKey, target.username);
    await this.audit.record(tx, {
      action: 'operator.login_unlocked',
      entity: { type: 'operator', id: target.id },
      actor: { type: 'operator', id: actor.id },
      app: input.app,
      reason,
    });
  }

  /** Call after the transaction has committed, and not for a replayed request. */
  logUnlocked(operatorId: string): void {
    this.logger.info({ event: 'login_unlocked', operatorId }, 'unlocked');
  }
}
