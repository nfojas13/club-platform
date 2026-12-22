import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import { ProblemException } from '../../common/errors/problem.js';
import { LOGGER } from '../../common/tokens.js';
import { authRepository, type OperatorRow } from '../../db/auth-repository.js';
import { Database } from '../../db/index.js';
import { AUDIT_PORT, type AuditPort } from './audit-port.js';
import type { AuthConfig } from './auth.config.js';
import { AUTH_CLOCK, AUTH_CONFIG, type AuthClock } from './auth.tokens.js';
import { RateLimitedError, forbidden, unauthenticated } from './auth-errors.js';
import { identifierHash, normalizeIp } from './identifiers.js';
import { PasswordHasher } from './password-hasher.js';
import { checkNewPassword } from './password-policy.js';
import { QueueFullError } from './semaphore.js';

/** Wrong current passwords: this many end the session, and the operator is slowed down meanwhile. */
export const PASSWORD_CHANGE_MAX_FAILURES = 5;
const PASSWORD_CHANGE_WINDOW_SECONDS = 900;

export interface ChangePasswordInput {
  readonly operatorId: string;
  readonly sessionId: string;
  readonly currentPassword: string;
  readonly newPassword: string;
  readonly ip: string | undefined;
}

type Outcome =
  | { kind: 'changed' }
  | { kind: 'wrong_current'; revoked: boolean }
  | { kind: 'expired' }
  | { kind: 'gone' };

/** Change of the operator's own password. The only call a must-change operator may make besides me and logout. */
@Injectable()
export class ChangePasswordService {
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(AUTH_CONFIG) private readonly config: AuthConfig,
    @Inject(PasswordHasher) private readonly hasher: PasswordHasher,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  async changePassword(input: ChangePasswordInput): Promise<void> {
    const idHash = identifierHash(this.config.identifierKey, 'password_change', input.operatorId);
    const ip = normalizeIp(input.ip);

    const first = await this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      async (tx) => ({
        operator: await authRepository.findOperatorById(tx, input.operatorId),
        recent: await authRepository.countRecentFailures(
          tx,
          'password_change',
          idHash,
          PASSWORD_CHANGE_WINDOW_SECONDS,
        ),
      }),
    );
    const operator = first.operator;
    if (operator === undefined || operator.status !== 'active') throw unauthenticated();
    if (first.recent.count >= PASSWORD_CHANGE_MAX_FAILURES && first.recent.lastAt !== null) {
      const waited = (first.recent.now.getTime() - first.recent.lastAt.getTime()) / 1000;
      throw new RateLimitedError(Math.max(1, Math.ceil(PASSWORD_CHANGE_WINDOW_SECONDS - waited)));
    }
    const now = this.clock();
    if (operator.mustChangeBy !== null && operator.mustChangeBy.getTime() <= now.getTime()) {
      await this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
        authRepository.revokeSession(tx, input.sessionId, 'temporary_password_expired'),
      );
      throw forbidden('temporary_password_expired');
    }

    const correct = await this.guarded(() =>
      this.hasher.verify(operator.passwordHash, input.currentPassword),
    );
    if (!correct) {
      const revoked = await this.database.withTransaction(
        { isolation: 'read committed' },
        async (tx) => {
          await authRepository.recordPasswordChangeFailure(tx, idHash, ip);
          const failures = await authRepository.addPasswordChangeFailure(tx, input.sessionId);
          if (failures < PASSWORD_CHANGE_MAX_FAILURES) return false;
          await authRepository.revokeSession(tx, input.sessionId, 'password_change_failures');
          return true;
        },
      );
      this.logger.info({ event: 'password_change_refused', revoked }, 'current password wrong');
      throw forbidden('current_password_incorrect');
    }

    const problem = checkNewPassword(input.newPassword, {
      username: operator.username,
      displayName: operator.displayName,
      currentPassword: input.currentPassword,
    });
    if (problem !== undefined) {
      throw new ProblemException(422, 'validation_failed', 'The new password is not accepted.', [
        { pointer: '/newPassword', code: problem },
      ]);
    }
    const newHash = await this.guarded(() => this.hasher.hash(input.newPassword));

    const outcome = await this.database.withTransaction<Outcome>(
      { isolation: 'read committed' },
      async (tx) => {
        const locked: OperatorRow | undefined = await authRepository.lockOperatorForUpdate(
          tx,
          operator.id,
        );
        const session = await authRepository.findSession(tx, input.sessionId);
        if (
          locked === undefined ||
          locked.status !== 'active' ||
          locked.passwordHash !== operator.passwordHash ||
          session === undefined ||
          session.operatorId !== operator.id ||
          session.revokedAt !== null
        ) {
          return { kind: 'gone' };
        }
        // The database ends every other session of the operator; this one stays (README, rules).
        await authRepository.keepSessionDuringPasswordChange(tx, input.sessionId);
        const replaced = await authRepository.replacePasswordHash(tx, {
          operatorId: operator.id,
          expectedHash: operator.passwordHash,
          newHash,
          clearMustChange: true,
        });
        if (!replaced) return { kind: 'gone' };
        await authRepository.resetPasswordChangeFailures(tx, input.sessionId);
        await this.audit.record(tx, {
          action: 'operator.password_changed',
          entity: { type: 'operator', id: operator.id },
          actor: { type: 'operator', id: operator.id },
          app: session.app === 'manager_mobile' ? 'manager_mobile' : 'manager_web',
          changes: {
            credentialChanged: { new: true },
            mustChangePassword: { old: locked.mustChangePassword, new: false },
          },
        });
        return { kind: 'changed' };
      },
    );
    if (outcome.kind !== 'changed') throw unauthenticated();
    this.logger.info({ event: 'password_changed', operatorId: operator.id }, 'password changed');
  }

  private async guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof QueueFullError) throw new RateLimitedError(1);
      throw err;
    }
  }
}
