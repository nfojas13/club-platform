import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import { ProblemCodes, ProblemException, notFound } from '../../common/errors/problem.js';
import { LOGGER } from '../../common/tokens.js';
import { UNLOCK_IP, authRepository } from '../../db/auth-repository.js';
import { Database } from '../../db/index.js';
import { AUDIT_PORT, type AuditPort } from './audit-port.js';
import type { AuthConfig } from './auth.config.js';
import { AUTH_CONFIG } from './auth.tokens.js';
import { forbidden } from './auth-errors.js';
import { identifierHash, normalizeUsername } from './identifiers.js';

/**
 * Lets an owner end the throttle of one operator at once, for every address. The contract has no
 * endpoint for it yet (see the report), so P1-17 or a later task calls this service function.
 * The unlock is a marker row in `login_attempts` (an application role cannot delete there): the
 * counts start again after it. It is audited as a state transition.
 */
@Injectable()
export class UnlockService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(AUTH_CONFIG) private readonly config: AuthConfig,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  async unlockLogin(input: {
    actorOperatorId: string;
    targetOperatorId: string;
    reason: string;
  }): Promise<void> {
    const reason = input.reason.trim();
    if (reason.length < 1 || reason.length > 500) {
      throw new ProblemException(400, ProblemCodes.validationFailed, 'A reason is required.', [
        { pointer: '/reason', code: reason.length < 1 ? 'required' : 'too_big' },
      ]);
    }
    await this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      const actor = await authRepository.findOperatorById(tx, input.actorOperatorId);
      // The owner check is made here as well as by the caller's permission guard.
      if (
        actor === undefined ||
        actor.status !== 'active' ||
        !(await authRepository.holdsOwnerSet(tx, actor.id))
      ) {
        throw forbidden('owner_required');
      }
      const target = await authRepository.findOperatorById(tx, input.targetOperatorId);
      if (target === undefined) throw notFound();
      await authRepository.recordAttempt(tx, {
        identifierHash: identifierHash(
          this.config.identifierKey,
          'login',
          normalizeUsername(target.username),
        ),
        ip: UNLOCK_IP,
        succeeded: true,
      });
      await this.audit.record(tx, {
        action: 'operator.login_unlocked',
        entity: { type: 'operator', id: target.id },
        actor: { type: 'operator', id: actor.id },
        app: 'server',
        reason,
      });
    });
    this.logger.info({ event: 'login_unlocked', operatorId: input.targetOperatorId }, 'unlocked');
  }
}
