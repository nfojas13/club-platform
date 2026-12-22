import { Inject, Injectable } from '@nestjs/common';
import type { CurrentOperator } from '@club/contracts';
import { PERMISSION_KEYS } from '@club/contracts';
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
import {
  hashRefreshToken,
  identifierHash,
  newRefreshToken,
  normalizeIp,
  normalizeUsername,
} from './identifiers.js';
import { LoginGate } from './login-gate.js';
import { PasswordHasher } from './password-hasher.js';
import { MOBILE_PERMISSION, buildProfile, holdsPermission } from './profile.js';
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

/** Idle limit and absolute limit of a session family (ADR 0017). */
const IDLE_MS = 7 * 24 * 3600 * 1000;
const ABSOLUTE_MS = 30 * 24 * 3600 * 1000;

type Cause = 'wrong_password' | 'disabled' | 'temporary_password_expired' | 'mobile_not_permitted';
/**
 * Audit entries of a failure are written after the recording transaction, in a transaction of
 * their own (see `writeFailureAudits`). `capped` entries are checked again against the cap there.
 */
interface PendingAudit {
  readonly entry: AuditEntry;
  readonly capped: boolean;
}
interface FailureAudits {
  readonly operatorId: string;
  readonly entries: readonly PendingAudit[];
}
type Outcome =
  | { kind: 'ok'; result: LoginResult }
  | { kind: 'failed'; cause: Cause; audits?: FailureAudits }
  | { kind: 'forbidden'; audits?: FailureAudits };

/** Operator sign-in (P1-14). Refresh, rotation and logout are P1-15. */
@Injectable()
export class LoginService {
  readonly #gate: LoginGate;

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(AUTH_CONFIG) private readonly config: AuthConfig,
    @Inject(PasswordHasher) private readonly hasher: PasswordHasher,
    @Inject(AccessTokenService) private readonly tokens: AccessTokenService,
    @Inject(AUDIT_PORT) private readonly audit: AuditPort,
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
      return await this.run(input, ip);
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
        const audits = await this.auditFailure(tx, input, operator, failure, stats);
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
    operator: OperatorRow | undefined,
    cause: Cause,
    stats: { pairFailures: number; userFailures: number },
  ): Promise<FailureAudits | undefined> {
    const count = stats.pairFailures + 1;
    const t = this.config.throttle;
    // The band trips when this failure reaches the limit. For a known operator the trip is recorded
    // once per window (looked up, so a concurrent failure or a skipped count cannot repeat it); for an
    // unknown name only the crossing itself is logged.
    let bandTripped = false;
    if (stats.userFailures + 1 >= t.userMaxFailures) {
      bandTripped =
        operator === undefined
          ? stats.userFailures + 1 === t.userMaxFailures
          : (await authRepository.countAuditRows(
              tx,
              'operator.login_throttle_user_band_tripped',
              operator.id,
              t.userWindowSeconds,
            )) === 0;
      if (bandTripped) {
        // The alert hook for a distributed attack on one name (ADR 0017, H2).
        this.logger.warn(
          { event: 'login_throttle_user_band_tripped', operatorId: operator?.id ?? null },
          'per-username login band tripped',
        );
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
    if (bandTripped) {
      entries.push({
        entry: this.failureEntry(operator, 'operator.login_throttle_user_band_tripped', input.app, {
          attemptCount: { new: stats.userFailures + 1 },
          app: { new: input.app },
        }),
        capped: false,
      });
    }
    return entries.length === 0 ? undefined : { operatorId: operator.id, entries };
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
    try {
      await this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
        await authRepository.lockKey(tx, `login-audit:${audits.operatorId}`);
        for (const { entry, capped } of audits.entries) {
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
    const data = await authRepository.profileData(tx, current.id);
    const catalogue: readonly string[] = PERMISSION_KEYS;
    const preview = buildProfile(current, '', data, catalogue);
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

    // At most N live sessions per operator: the oldest ones end (reason session_limit).
    const live = await authRepository.liveSessionIds(tx, current.id, now);
    const excess = live.length - (this.config.maxSessionsPerOperator - 1);
    for (const id of live.slice(0, Math.max(0, excess))) {
      await authRepository.revokeSession(tx, id, 'session_limit');
    }

    const refreshToken = newRefreshToken();
    const absoluteExpiresAt = new Date(now.getTime() + ABSOLUTE_MS);
    const expiresAt = new Date(Math.min(now.getTime() + IDLE_MS, absoluteExpiresAt.getTime()));
    const sessionId = await authRepository.insertSession(tx, {
      operatorId: current.id,
      app: input.app,
      deviceLabel: input.deviceLabel ?? null,
      refreshTokenHash: hashRefreshToken(refreshToken),
      createdAt: now,
      expiresAt,
      absoluteExpiresAt,
    });

    let authVersion = current.authVersion;
    // Only a hash that is still weaker than the configured cost is replaced, never one that
    // another login has just upgraded.
    if (
      upgradedHash !== undefined &&
      this.hasher.upgradeTarget(current.passwordHash) !== undefined
    ) {
      // The database ends the operator's other sessions when the hash changes, and raises
      // auth_version. This session is the one to keep; the new version goes into the token.
      await authRepository.keepSessionDuringPasswordChange(tx, sessionId);
      const replaced = await authRepository.replacePasswordHash(tx, {
        operatorId: current.id,
        expectedHash: current.passwordHash,
        newHash: upgradedHash,
        clearMustChange: false,
      });
      if (replaced) {
        authVersion =
          (await authRepository.findOperatorById(tx, current.id))?.authVersion ?? authVersion;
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
        refreshToken,
        refreshTokenExpiresAt: expiresAt.toISOString(),
        refreshMaxAgeSeconds: Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000)),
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
