import { Inject, Injectable } from '@nestjs/common';
import type { CurrentOperator } from '@club/contracts';
import type { Logger } from 'pino';
import { LOGGER } from '../../common/tokens.js';
import { authRepository, type OperatorRow } from '../../db/auth-repository.js';
import { Database, type Transaction } from '../../db/index.js';
import { AccessTokenService } from './access-token.js';
import { AUDIT_PORT, type AuditEntry, type AuditPort } from './audit-port.js';
import type { AuthConfig } from './auth.config.js';
import { RateLimitedError, forbidden, invalidCredentials } from './auth-errors.js';
import {
  AUTH_CLOCK,
  AUTH_CONFIG,
  AUTH_SLEEP,
  type AuthClock,
  type AuthSleep,
} from './auth.tokens.js';
import { loadProfile } from './current-operator.service.js';
import { cleanDeviceLabel } from './device-label.js';
import { identifierHash, normalizeIp, normalizeUsername } from './identifiers.js';
import { LoginGate } from './login-gate.js';
import { PasswordHasher } from './password-hasher.js';
import { MOBILE_PERMISSION, holdsPermission } from './profile.js';
import { SessionService } from '../sessions/index.js';
import { QueueFullError } from './semaphore.js';
import { decideThrottle } from './throttle.js';

export type LoginApp = 'manager_web' | 'manager_mobile';

export interface LoginInput {
  readonly username: string;
  readonly password: string;
  readonly deviceLabel?: string | undefined;
  readonly app: LoginApp;
  /** `req.ip`, which Express derives from the peer or, only when TRUST_PROXY says so, from the proxy. */
  readonly ip: string | undefined;
}

export interface LoginResult {
  readonly accessToken: string;
  readonly accessTokenExpiresAt: string;
  /** The web controller moves this into a cookie; only the mobile response body may carry it. */
  readonly refreshToken: string;
  readonly refreshTokenExpiresAt: string;
  readonly refreshMaxAgeSeconds: number;
  readonly operator: CurrentOperator;
}

type Cause = 'wrong_password' | 'disabled' | 'temporary_password_expired' | 'mobile_not_permitted';
/**
 * Audit entries of a failure are written after the recording transaction, in a transaction of
 * their own (see `writeFailureAudits`). `capped` entries are checked again against the cap there.
 */
interface PendingAudit {
  readonly entry: AuditEntry;
  readonly capped: boolean;
  /** The username band trip: written and warned about once per window and unlock. */
  readonly bandTrip?: { readonly unlock: string | undefined };
}
interface FailureAudits {
  readonly operatorId: string;
  readonly entries: readonly PendingAudit[];
}
type Outcome =
  | { kind: 'ok'; result: LoginResult }
  | { kind: 'failed'; cause: Cause; audits?: FailureAudits }
  | { kind: 'forbidden'; audits?: FailureAudits };

/** Operator sign-in (P1-14). The session family, refresh and logout belong to `SessionService` (P1-15). */
@Injectable()
export class LoginService {
  readonly #gate: LoginGate;

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(AUTH_CONFIG) private readonly config: AuthConfig,
    @Inject(PasswordHasher) private readonly hasher: PasswordHasher,
    @Inject(AccessTokenService) private readonly tokens: AccessTokenService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(AUTH_CLOCK) private readonly clock: AuthClock,
    @Inject(AUTH_SLEEP) private readonly sleep: AuthSleep,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {
    this.#gate = new LoginGate(config.ipMaxInFlight, config.maxDelayed, config.ipMaxDelayed);
  }

  async login(input: LoginInput): Promise<LoginResult> {
    const ip = normalizeIp(input.ip);
    // First of all, and without touching the database: too many requests of one client at once.
    const release = this.#gate.enter(ip);
    try {
      // Cleaned once, for the session row and the audit alike.
      return await this.run({ ...input, deviceLabel: cleanDeviceLabel(input.deviceLabel) }, ip);
    } finally {
      release();
    }
  }

  private async run(input: LoginInput, ip: string): Promise<LoginResult> {
    const username = normalizeUsername(input.username);
    const idHash = identifierHash(this.config.identifierKey, 'login', username);
    const lockKey = `login:${idHash}:${ip}`;

    // 1. The throttle runs first, so that a refused or delayed request costs no hashing and, when
    // an address floods, writes no row.
    const first = await this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      async (tx) => {
        const stats = await authRepository.attemptStats(tx, idHash, ip, this.windows());
        return {
          decision: decideThrottle(stats, this.config.throttle, stats.now),
          // Failures of this client (address or pair), not of the name: tells an attacker from a
          // bystander when the delay bands are full.
          clientHasFailures: stats.pairFailures > 0 || stats.ipFailures > 0,
        };
      },
    );
    const { decision } = first;
    if (decision.kind === 'refuse') {
      this.logger.info({ event: 'login_refused', reason: decision.reason }, 'login refused');
      throw new RateLimitedError(decision.retryAfterSeconds);
    }
    if (decision.delayMs > 0) {
      await this.#gate.delay(ip, decision.delayMs, this.sleep, first.clientHasFailures);
    }

    // 2. The same work for every kind of failure: exactly one Argon2id verification.
    const operator = await this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      (tx) => authRepository.findOperatorByUsername(tx, username),
    );
    const cause = operator === undefined ? undefined : unusable(operator, this.clock());
    const usable = operator !== undefined && cause === undefined;
    const stored = usable ? operator.passwordHash : this.hasher.dummyHash();
    const matches = await this.guarded(() => this.hasher.verify(stored, input.password));
    const verified = usable && matches;

    // 3. A better hash is made before the transaction, so that it stays short. Without a free hash
    // slot the upgrade is skipped: a login never waits or fails because of it.
    const target =
      verified && this.config.rehashOnLogin
        ? this.hasher.upgradeTarget(operator.passwordHash)
        : undefined;
    const upgraded =
      target === undefined ? undefined : await this.hasher.tryHash(input.password, target);

    // 4. One transaction records the outcome. It takes a lock on the (name, address) pair and counts
    // again, so that a burst of parallel guesses cannot all slip past the check made in step 1.
    const outcome = await this.database.withTransaction<Outcome | RateLimitedError>(
      { isolation: 'read committed' },
      async (tx) => {
        await authRepository.lockKey(tx, lockKey);
        const stats = await authRepository.attemptStats(tx, idHash, ip, this.windows());
        const again = decideThrottle(stats, this.config.throttle, stats.now);
        if (again.kind === 'refuse') return new RateLimitedError(again.retryAfterSeconds);
        let failure: Cause = cause ?? 'wrong_password';
        if (verified) {
          const done = await this.complete(tx, operator, input, idHash, ip, upgraded);
          if (done.kind !== 'failed') return done;
          failure = done.cause;
        }
        // The strike commits with this transaction. Its audit entries are written afterwards in a
        // transaction of their own: a failed audit record poisons its transaction (P1-11), and
        // that must never undo a strike.
        await authRepository.recordAttempt(tx, { identifierHash: idHash, ip, succeeded: false });
        const audits = await this.auditFailure(tx, input, idHash, operator, failure, stats);
        return { kind: 'failed', cause: failure, ...(audits === undefined ? {} : { audits }) };
      },
    );

    if (outcome instanceof RateLimitedError) throw outcome;
    if (outcome.kind !== 'ok' && outcome.audits !== undefined) {
      await this.writeFailureAudits(outcome.audits);
    }
    if (outcome.kind === 'ok') {
      this.logger.info(
        { event: 'login_succeeded', operatorId: outcome.result.operator.id, app: input.app },
        'operator signed in',
      );
      return outcome.result;
    }
    if (outcome.kind === 'forbidden') throw forbidden();
    // No username, address or reason: the log line is the same for every failure.
    this.logger.info({ event: 'login_failed', app: input.app }, 'login failed');
    throw invalidCredentials();
  }

  /**
   * Decides which audit entries a failed login gets (see `writeFailureAudits` for the write). Volume is bounded by operator and window, not by pair (M-B): the first
   * failure of an (operator, address) pair is audited only while the operator has fewer than
   * `auditMaxFailures` audited failures in the window (or no failure at all in the window), plus the
   * start of a lock and the first trip of the per-username band. `login_attempts` keeps the detail.
   */
  private async auditFailure(
    tx: Transaction,
    input: LoginInput,
    idHash: string,
    operator: OperatorRow | undefined,
    cause: Cause,
    stats: { pairFailures: number; userFailures: number },
  ): Promise<FailureAudits | undefined> {
    const count = stats.pairFailures + 1;
    const t = this.config.throttle;
    // The band trips when this failure reaches the limit. For a known operator the trip is recorded
    // once per window, and again after an unlock. It is looked up here, so that a skipped count
    // cannot repeat it, and again under the lock of `writeFailureAudits`, where parallel failures
    // are told apart. For an unknown name only the crossing itself is logged.
    let bandTrip: PendingAudit['bandTrip'];
    if (stats.userFailures + 1 >= t.userMaxFailures) {
      if (operator === undefined) {
        if (stats.userFailures + 1 === t.userMaxFailures) this.warnBandTripped(null);
      } else {
        const unlock = await authRepository.lastUnlock(tx, idHash, t.userWindowSeconds);
        const recorded = await authRepository.bandTripRecorded(
          tx,
          operator.id,
          t.userWindowSeconds,
          unlock,
        );
        if (!recorded) bandTrip = { unlock };
      }
    }
    if (operator === undefined) return undefined;
    const entries: PendingAudit[] = [];
    if (stats.pairFailures === 0) {
      const audited =
        stats.userFailures === 0
          ? 0
          : await authRepository.countAuditRows(
              tx,
              'operator.login_failed',
              operator.id,
              t.userWindowSeconds,
            );
      if (stats.userFailures === 0 || audited < this.config.auditMaxFailures) {
        entries.push({
          entry: this.failureEntry(operator, 'operator.login_failed', input.app, {
            cause: { new: cause },
            attemptCount: { new: count },
            app: { new: input.app },
          }),
          // The first failure of a window is always audited; later ones only below the cap.
          capped: stats.userFailures > 0,
        });
      }
    }
    if (count >= t.pairMaxFailures) {
      const wait = decideThrottle(
        { pairFailures: count, pairLastFailureAt: new Date(), userFailures: 0, ipFailures: 0 },
        t,
        new Date(),
      );
      entries.push({
        entry: this.failureEntry(operator, 'operator.login_throttled', input.app, {
          attemptCount: { new: count },
          waitSeconds: { new: wait.kind === 'refuse' ? wait.retryAfterSeconds : 0 },
          app: { new: input.app },
        }),
        capped: false,
      });
    }
    if (bandTrip !== undefined) {
      entries.push({
        entry: this.failureEntry(operator, 'operator.login_throttle_user_band_tripped', input.app, {
          attemptCount: { new: stats.userFailures + 1 },
          app: { new: input.app },
          ...(bandTrip.unlock === undefined ? {} : { afterUnlockAt: { new: bandTrip.unlock } }),
        }),
        capped: false,
        bandTrip,
      });
    }
    return entries.length === 0 ? undefined : { operatorId: operator.id, entries };
  }

  /** The alert hook for a distributed attack on one name (ADR 0017, H2). */
  private warnBandTripped(operatorId: string | null): void {
    this.logger.warn(
      { event: 'login_throttle_user_band_tripped', operatorId },
      'per-username login band tripped',
    );
  }

  private failureEntry(
    operator: OperatorRow,
    action: string,
    app: LoginApp,
    changes: NonNullable<AuditEntry['changes']>,
  ): AuditEntry {
    return {
      action,
      entity: { type: 'operator', id: operator.id },
      actor: { type: 'system' },
      app,
      changes,
    };
  }

  /**
   * Writes the audit entries of a failure, after the strike was committed, in a transaction of its
   * own. The audit service poisons a transaction when a record fails, so sharing the strike's
   * transaction (or a savepoint in it) would let a broken audit undo the strike. If this fails,
   * only the entries are lost: the strike stays, the answer is the same as without the failure, so a
   * broken audit cannot be used to learn anything. The operator's advisory lock makes the cap exact
   * for parallel failures from different addresses.
   */
  private async writeFailureAudits(audits: FailureAudits): Promise<void> {
    // The warning must come even when the audit cannot be written, and only once.
    let bandTripOpen = audits.entries.some((pending) => pending.bandTrip !== undefined);
    const warn = () => {
      if (bandTripOpen) this.warnBandTripped(audits.operatorId);
      bandTripOpen = false;
    };
    try {
      await this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
        await authRepository.lockKey(tx, `login-audit:${audits.operatorId}`);
        for (const { entry, capped, bandTrip } of audits.entries) {
          if (bandTrip !== undefined) {
            const recorded = await authRepository.bandTripRecorded(
              tx,
              audits.operatorId,
              this.config.throttle.userWindowSeconds,
              bandTrip.unlock,
            );
            if (recorded) {
              bandTripOpen = false;
              continue;
            }
            warn();
          }
          if (capped) {
            const audited = await authRepository.countAuditRows(
              tx,
              entry.action,
              audits.operatorId,
              this.config.throttle.userWindowSeconds,
            );
            if (audited >= this.config.auditMaxFailures) continue;
          }
          await this.audit.record(tx, entry);
        }
      });
    } catch {
      warn();
      this.logger.error({ event: 'audit_failed' }, 'a failed login could not be audited');
    }
  }

  /**
   * Success path, inside the recording transaction. Returns `failed` when the account changed
   * since the password was checked (disabled, password really replaced).
   */
  private async complete(
    tx: Transaction,
    checked: OperatorRow,
    input: LoginInput,
    idHash: string,
    ip: string,
    upgradedHash: string | undefined,
  ): Promise<Outcome> {
    const now = this.clock();
    // Always FOR UPDATE: it serializes this operator's logins, so the session count below cannot be
    // raced past the cap, and two logins on an old hash queue instead of deadlocking on a share lock.
    const current = await authRepository.lockOperatorForUpdate(tx, checked.id);
    if (current === undefined) return { kind: 'failed', cause: 'wrong_password' };
    const reason = unusable(current, now);
    if (reason !== undefined) return { kind: 'failed', cause: reason };
    if (current.passwordHash !== checked.passwordHash) {
      // Another login upgraded the hash, or the password really changed. Check again against what
      // is stored now; a legitimate login is never counted as a failure.
      const same = await this.guarded(() =>
        this.hasher.verify(current.passwordHash, input.password),
      );
      if (!same) return { kind: 'failed', cause: 'wrong_password' };
    }
    // The session does not exist yet; its id is put in below.
    const preview = await loadProfile(tx, current, '');
    // Checked after the password, so that "no permission" cannot be used to guess passwords.
    if (input.app === 'manager_mobile' && !holdsPermission(preview, MOBILE_PERMISSION)) {
      return {
        kind: 'forbidden',
        audits: {
          operatorId: current.id,
          entries: [
            {
              entry: this.failureEntry(current, 'operator.login_failed', input.app, {
                cause: { new: 'mobile_not_permitted' },
                attemptCount: { new: 0 },
                app: { new: input.app },
              }),
              capped: false,
            },
          ],
        },
      };
    }

    // The session family is the sessions module's: it ends the oldest sessions beyond the cap
    // (reason session_limit) and makes the refresh token. The operator row is locked above.
    const family = await this.sessions.createFamily(tx, {
      operatorId: current.id,
      app: input.app,
      deviceLabel: input.deviceLabel ?? null,
      maxLiveSessions: this.config.maxSessionsPerOperator,
    });
    const sessionId = family.sessionId;

    let authVersion = family.authVersion;
    // Only a hash that is still weaker than the configured cost is replaced, never one that
    // another login has just upgraded.
    if (
      upgradedHash !== undefined &&
      this.hasher.upgradeTarget(current.passwordHash) !== undefined
    ) {
      // The database ends the operator's other sessions when the hash changes, and raises
      // auth_version. This session is the one to keep; the new version goes into the token.
      const replaced = await this.sessions.changeOwnPassword(tx, {
        operatorId: current.id,
        sessionId,
        passwordHash: upgradedHash,
        expectedHash: current.passwordHash,
        clearMustChange: false,
      });
      if (replaced !== undefined) {
        authVersion = replaced.authVersion;
        this.logger.info(
          { event: 'password_hash_upgraded', operatorId: current.id },
          'hash upgraded',
        );
      }
    }

    await authRepository.recordAttempt(tx, { identifierHash: idHash, ip, succeeded: true });
    await this.audit.record(tx, {
      action: 'operator.login_succeeded',
      entity: { type: 'operator', id: current.id },
      actor: { type: 'operator', id: current.id },
      app: input.app,
      changes: {
        sessionId: { new: sessionId },
        app: { new: input.app },
        ...(input.deviceLabel === undefined ? {} : { deviceLabel: { new: input.deviceLabel } }),
      },
    });

    const signed = this.tokens.sign(
      {
        sub: current.id,
        sid: sessionId,
        av: authVersion,
        ...(current.mustChangePassword ? { scp: 'password_change' as const } : {}),
      },
      now,
    );
    return {
      kind: 'ok',
      result: {
        accessToken: signed.token,
        accessTokenExpiresAt: signed.expiresAt.toISOString(),
        refreshToken: family.refreshToken,
        refreshTokenExpiresAt: family.refreshTokenExpiresAt,
        refreshMaxAgeSeconds: family.refreshTokenMaxAgeSeconds,
        operator: { ...preview, sessionId },
      },
    };
  }

  private windows() {
    const t = this.config.throttle;
    return {
      pairSeconds: t.pairWindowSeconds,
      userSeconds: t.userWindowSeconds,
      ipSeconds: t.ipWindowSeconds,
    };
  }

  /** A full hashing queue answers 429 at once instead of piling up memory. */
  private async guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (err instanceof QueueFullError) throw new RateLimitedError(1);
      throw err;
    }
  }
}

/** Why an account cannot sign in, or undefined when it can. */
function unusable(operator: OperatorRow, now: Date): Cause | undefined {
  if (operator.status !== 'active') return 'disabled';
  if (operator.mustChangeBy !== null && operator.mustChangeBy.getTime() <= now.getTime()) {
    return 'temporary_password_expired';
  }
  return undefined;
}
