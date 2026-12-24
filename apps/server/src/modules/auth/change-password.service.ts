import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import { ProblemException } from '../../common/errors/problem.js';
import { LOGGER } from '../../common/tokens.js';
import { authRepository, type OperatorRow } from '../../db/auth-repository.js';
import {
  Database,
  IdempotencyHasher,
  IdempotencyService,
  idempotencyKeyReused,
  idempotencyScope,
  type Transaction,
} from '../../db/index.js';
import { AUDIT_PORT, type AuditPort } from './audit-port.js';
import type { AuthConfig } from './auth.config.js';
import { AUTH_CLOCK, AUTH_CONFIG, type AuthClock } from './auth.tokens.js';
import { RateLimitedError, forbidden, unauthenticated } from './auth-errors.js';
import { identifierHash, normalizeIp } from './identifiers.js';
import { PasswordHasher } from './password-hasher.js';
import { checkNewPassword } from './password-policy.js';
import { SessionService } from '../sessions/index.js';
import { QueueFullError } from './semaphore.js';

/** Wrong current passwords: this many end the session, and the operator is slowed down meanwhile. */
export const PASSWORD_CHANGE_MAX_FAILURES = 5;
const PASSWORD_CHANGE_WINDOW_SECONDS = 900;
/**
 * All attempts that may write a strike in one window, right password or not: it bounds the rows a
 * caller can add to `login_attempts` (a refused new password, repeated, is refunded every time).
 */
export const PASSWORD_CHANGE_MAX_ATTEMPTS = 20;

export interface ChangePasswordInput {
  readonly operatorId: string;
  readonly sessionId: string;
  /** `auth_version` of the verified token. A change since then is a stale sign-in. */
  readonly authVersion: number;
  /** The `Idempotency-Key` header, already checked by `parseIdempotencyKey`. */
  readonly idempotencyKey: string;
  readonly currentPassword: string;
  readonly newPassword: string;
  readonly ip: string | undefined;
  /** The guard's verdict by the database clock. The service also checks its own clock. */
  readonly temporaryPasswordExpired: boolean;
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
    @Inject(IdempotencyService) private readonly idempotency: IdempotencyService,
    @Inject(IdempotencyHasher) private readonly requestHasher: IdempotencyHasher,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  async changePassword(input: ChangePasswordInput): Promise<void> {
    const idHash = identifierHash(this.config.identifierKey, 'password_change', input.operatorId);
    const ip = normalizeIp(input.ip);

    const first = await this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      async (tx) => ({ operator: await authRepository.findOperatorById(tx, input.operatorId) }),
    );
    const operator = first.operator;
    // The guard checked this a moment ago; a change in between (another password change, a disable)
    // makes the token stale, and that must not be counted as a wrong password.
    if (
      operator === undefined ||
      operator.status !== 'active' ||
      operator.authVersion !== input.authVersion
    ) {
      throw unauthenticated();
    }
    const now = this.clock();
    if (
      input.temporaryPasswordExpired ||
      (operator.mustChangeBy !== null && operator.mustChangeBy.getTime() <= now.getTime())
    ) {
      const ending = { sessionId: input.sessionId, reason: 'temporary_password_expired' };
      const ended = await this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
        this.sessions.endSession(tx, ending),
      );
      if (ended) await this.sessions.auditEnded(ending);
      throw forbidden('temporary_password_expired');
    }

    // The request hash covers the passwords as an HMAC with a server key; the response is 204
    // without a body, so nothing else secret is stored. The scope names the operator.
    const scope = idempotencyScope({
      actor: { type: 'operator', id: operator.id },
      method: 'POST',
      routeTemplate: '/api/v1/auth/change-password',
    });
    const requestHash = this.requestHasher.hash({
      scope,
      body: { currentPassword: input.currentPassword, newPassword: input.newPassword },
    });
    const request = { scope, key: input.idempotencyKey, requestHash };

    // The strike is reserved BEFORE the password is checked (short transaction, advisory lock), so a
    // burst of parallel requests cannot all pass a limit that none has counted yet. At most the
    // limit's worth of verifications can start per window; the rest get 429 without any hashing.
    //
    // A repeat of a change that succeeded (the answer was lost) gets the stored 204 (rule 11) and
    // writes nothing. Its current password is no longer the current one, so this comes before the
    // password check, but only AFTER both limits, under the same lock. The 204 records nothing, so
    // at either limit it must not be given: matching and non-matching requests both get 429, or the
    // answer would test passwords for free. A genuine repeat waits for the window like any other.
    // Below the limits every request that does not match is counted before the lock is released.
    const reservation = await this.database.withTransaction(
      { isolation: 'read committed' },
      async (tx) => {
        const used = await authRepository.lockPasswordChanges(
          tx,
          idHash,
          PASSWORD_CHANGE_WINDOW_SECONDS,
        );
        if (
          used.failures >= PASSWORD_CHANGE_MAX_FAILURES ||
          used.attempts >= PASSWORD_CHANGE_MAX_ATTEMPTS
        ) {
          return { kind: 'limited' as const, retryAfterSeconds: used.retryAfterSeconds };
        }
        const stored = await this.idempotency.lookupIn(tx, request);
        if (stored === 'same_request') return { kind: 'replay' as const };
        await authRepository.addPasswordChangeStrike(tx, idHash, ip);
        return { kind: 'reserved' as const, stored };
      },
    );
    if (reservation.kind === 'limited') {
      throw new RateLimitedError(reservation.retryAfterSeconds);
    }
    if (reservation.kind === 'replay') {
      this.logger.info(
        { event: 'password_change_replayed', operatorId: operator.id },
        'password change repeated',
      );
      return;
    }
    const { stored } = reservation;

    let correct: boolean;
    try {
      correct = await this.guarded(() =>
        this.hasher.verify(operator.passwordHash, input.currentPassword),
      );
    } catch (err) {
      // The password could not be checked (full hash queue): that is not a wrong password.
      await this.refund(idHash, ip);
      throw err;
    }
    // A right password never burns the allowance, whatever happens next (policy refusal, retry).
    if (correct) await this.refund(idHash, ip);
    if (!correct) {
      const ending = { sessionId: input.sessionId, reason: 'password_change_failures' };
      const revoked = await this.database.withTransaction(
        { isolation: 'read committed' },
        async (tx) => {
          const failures = await authRepository.addPasswordChangeFailure(tx, input.sessionId);
          if (failures < PASSWORD_CHANGE_MAX_FAILURES) return false;
          return this.sessions.endSession(tx, ending);
        },
      );
      if (revoked) await this.sessions.auditEnded(ending);
      this.logger.info({ event: 'password_change_refused', revoked }, 'current password wrong');
      throw forbidden('current_password_incorrect');
    }

    // Only after the password check, so that a key in use never makes guessing free.
    if (stored === 'other_request') throw idempotencyKeyReused();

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

    // Everything above is read-only or counts failures and must survive a refusal, so it is outside
    // the idempotent operation (a refusal there would roll it back).
    await this.idempotency.run(request, async (tx) => {
      const outcome = await this.replace(tx, input, operator, newHash);
      // Not a 2xx: nothing is stored and the key can be used again.
      if (outcome.kind !== 'changed') throw unauthenticated();
      return { status: 204 };
    });
    this.logger.info({ event: 'password_changed', operatorId: operator.id }, 'password changed');
  }

  /** The write of the change, in the idempotent transaction. May run again after a deadlock. */
  private async replace(
    tx: Transaction,
    input: ChangePasswordInput,
    operator: OperatorRow,
    newHash: string,
  ): Promise<Outcome> {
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
    // The sessions module keeps this session and the database ends every other one of the operator
    // (the hash only changes while it is still the one that was verified).
    const replaced = await this.sessions.changeOwnPassword(tx, {
      operatorId: operator.id,
      sessionId: input.sessionId,
      passwordHash: newHash,
      expectedHash: operator.passwordHash,
      clearMustChange: true,
    });
    if (replaced === undefined) return { kind: 'gone' };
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
  }

  private refund(idHash: string, ip: string): Promise<void> {
    return this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
      authRepository.refundPasswordChange(tx, idHash, ip),
    );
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
