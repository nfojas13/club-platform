import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import { ProblemException, notFound } from '../../common/errors/problem.js';
import { LOGGER } from '../../common/tokens.js';
import { uuidv7 } from '../../common/uuid7.js';
import { Database, type Transaction } from '../../db/index.js';
import {
  sessionRepository,
  type IdleState,
  type OwnSessionRow,
  type RotatedSession,
  type SessionApp,
} from '../../db/session-repository.js';
import { generateRefreshToken, hashRefreshToken, isRefreshTokenShape } from './refresh-token.js';
import { decideRetiredToken } from './refresh-policy.js';
import { decodeSessionCursor, encodeSessionCursor } from './session-cursor.js';
import {
  ACCESS_TOKEN_ISSUER,
  SESSION_AUDIT,
  SESSION_SETTINGS,
  type AccessTokenIssuer,
  type AccessTokenSubject,
  type IssuedAccessToken,
  type SessionAuditPort,
  type SessionSettings,
} from './sessions.tokens.js';

/**
 * The signed-in operator and session of a request. The permission guard (P1-16) has already
 * checked, in the database, that the session is live, the operator is active and `auth_version`
 * matches; this module only acts on it.
 */
export interface SessionPrincipal {
  readonly operatorId: string;
  readonly sessionId: string;
}

export interface RefreshedTokens {
  readonly kind: 'rotated';
  readonly sessionId: string;
  readonly operatorId: string;
  readonly app: SessionApp;
  /** Plain text, shown once to the caller. Never log it. */
  readonly refreshToken: string;
  /** min(idle expiry, absolute expiry): the mobile `refreshTokenExpiresAt`. */
  readonly refreshTokenExpiresAt: string;
  readonly accessToken: IssuedAccessToken;
  /** True when a retired token was accepted under the grace rule. */
  readonly graceUsed: boolean;
}

/** `reuse` is true when a replaced token was presented and the family was revoked. */
export interface InvalidToken {
  readonly kind: 'invalid';
  readonly reuse: boolean;
}

/** The family rotated less than `minRotationSeconds` ago. The token was not consumed. */
export interface RotatedTooSoon {
  readonly kind: 'too_soon';
  readonly retryAfterSeconds: number;
}

export type RefreshOutcome = RefreshedTokens | InvalidToken | RotatedTooSoon;

export interface NewFamily {
  readonly sessionId: string;
  /** Plain text, shown once: the cookie or the mobile body. Never log it. */
  readonly refreshToken: string;
  readonly refreshTokenExpiresAt: string;
  readonly absoluteExpiresAt: string;
  readonly authVersion: number;
  readonly mustChangePassword: boolean;
}

export interface OwnSessionView {
  readonly id: string;
  readonly app: string;
  readonly deviceLabel?: string;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly expiresAt: string;
  readonly absoluteExpiresAt: string;
  readonly current: boolean;
}

export interface OwnSessionPage {
  readonly items: OwnSessionView[];
  readonly page: { readonly nextCursor?: string };
}

interface RevokedFamily {
  readonly sessionId: string;
  readonly operatorId: string;
  readonly app: SessionApp;
}

type Attempt =
  | RefreshedTokens
  /**
   * `revokedFamily` is set when this attempt revoked the family for reuse (to be audited);
   * `idleSession` when the token's session is past the idle limit (to be ended).
   */
  | (InvalidToken & {
      readonly revokedFamily?: RevokedFamily;
      readonly idleSession?: string;
    })
  | RotatedTooSoon
  /** The presented token was replaced earlier: the second step decides grace or reuse. */
  | { readonly kind: 'retired'; readonly sessionId: string };

const INVALID: InvalidToken = { kind: 'invalid', reuse: false };
const MAX_TRACKED_FAMILIES = 10_000;
/** One family accepting this many graces is not a lost response any more: alert. */
const GRACE_ALERT_THRESHOLD = 3;

const unauthenticated = (): ProblemException =>
  new ProblemException(401, 'unauthenticated', 'Sign in to continue.');

@Injectable()
export class SessionService {
  readonly #graceUses = new Map<string, number>();

  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(SESSION_AUDIT) private readonly audit: SessionAuditPort,
    @Inject(ACCESS_TOKEN_ISSUER) private readonly issuer: AccessTokenIssuer,
    @Inject(SESSION_SETTINGS) private readonly settings: SessionSettings,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  // ---------------------------------------------------------------------------------------------
  // Creating and renewing
  // ---------------------------------------------------------------------------------------------

  /**
   * Login (P1-14) calls this inside its own transaction, after the password is verified and the
   * operator row is locked, and audits `operator.login_succeeded` there. It is the only place that
   * makes a family, and it enforces the cap on live sessions.
   */
  async createFamily(
    tx: Transaction,
    input: {
      operatorId: string;
      app: SessionApp;
      deviceLabel?: string | null;
      /** At most this many live sessions stay (the new one included); the oldest end (`session_limit`). */
      maxLiveSessions: number;
    },
  ): Promise<NewFamily> {
    // Idle-expired sessions end first, so that they never push out a live one (ADR 0021).
    await this.endIdleSessions(tx, { operatorId: input.operatorId });
    // The caller holds the operator row lock, so two logins cannot race past the cap.
    await sessionRepository.revokeOldestLive(tx, {
      operatorId: input.operatorId,
      keep: Math.max(0, input.maxLiveSessions - 1),
    });
    const sessionId = uuidv7(Date.now());
    const refreshToken = generateRefreshToken();
    const row = await sessionRepository.createFamily(tx, {
      id: sessionId,
      operatorId: input.operatorId,
      app: input.app,
      deviceLabel: input.deviceLabel ?? null,
      tokenHash: hashRefreshToken(refreshToken),
      idleSeconds: this.settings.idleSeconds,
      absoluteSeconds: this.settings.absoluteSeconds,
    });
    return {
      sessionId,
      refreshToken,
      refreshTokenExpiresAt: row.expiresAt,
      absoluteExpiresAt: row.absoluteExpiresAt,
      authVersion: row.authVersion,
      mustChangePassword: row.mustChangePassword,
    };
  }

  issueAccessToken(subject: AccessTokenSubject): Promise<IssuedAccessToken> {
    return this.issuer.issue(subject);
  }

  /**
   * Rotates a refresh token. Never throws for a bad token: the answer is `invalid`, which the
   * routes turn into 401 `refresh_token_invalid` (unknown, expired, revoked, wrong route and reuse
   * look the same to the caller). `reuse` only tells the route to log it. `too_soon` is a 429.
   *
   * Two steps, each its own transaction:
   *  1. The token is the family's current one: rotate it, issue the access token and write the audit
   *     row in that transaction. An issuer or audit failure rolls the rotation back, so the client
   *     keeps a token that still works.
   *  2. The token was replaced earlier (a lost response, a second tab, or theft): decide grace or
   *     reuse under the family's row lock. This runs in a NEW transaction on purpose. The retired
   *     table stamps `retired_at = now()`, which is the START of the transaction that rotates, and
   *     "the most recent retired token" is found by that stamp. A transaction that began before the
   *     winner's but rotates after it would stamp an older time and invert the order, and the winner's
   *     next refresh would then look like reuse. A transaction that begins after the winner has
   *     committed (step 1 saw the retired row, so it has) always stamps a later time.
   */
  async refresh(input: { refreshToken: string; app: SessionApp }): Promise<RefreshOutcome> {
    if (!isRefreshTokenShape(input.refreshToken)) return INVALID;
    const oldHash = hashRefreshToken(input.refreshToken);
    const first = await this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
      this.#rotateCurrent(tx, oldHash, input.app),
    );
    if (first.kind !== 'retired') return this.#settle(first);
    const second = await this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
      this.#resolveRetired(tx, oldHash, input.app, first.sessionId),
    );
    return this.#settle(second);
  }

  /** After the commit: writes the reuse event, if there is one, and drops the internal detail. */
  async #settle(attempt: Attempt): Promise<RefreshOutcome> {
    if (attempt.kind === 'retired') return INVALID;
    if (attempt.kind === 'invalid') {
      if (attempt.revokedFamily !== undefined) await this.#auditReuse(attempt.revokedFamily);
      if (attempt.idleSession !== undefined) await this.endIdle(attempt.idleSession);
      return { kind: 'invalid', reuse: attempt.reuse };
    }
    return attempt;
  }

  async #rotateCurrent(tx: Transaction, oldHash: string, app: SessionApp): Promise<Attempt> {
    const refreshToken = generateRefreshToken();
    const minIntervalSeconds = this.settings.minRotationSeconds;
    const rotated = await sessionRepository.rotateCurrent(tx, {
      oldHash,
      newHash: hashRefreshToken(refreshToken),
      app,
      idleSeconds: this.settings.idleSeconds,
      minIntervalSeconds,
    });
    if (rotated !== undefined) return this.#finish(tx, rotated, refreshToken, false);

    // Not the current token of a live session of this app. Why?
    const current = await sessionRepository.inspectCurrent(tx, {
      hash: oldHash,
      app,
      minIntervalSeconds,
    });
    if (current !== undefined) {
      if (current.idle) return { ...INVALID, idleSession: current.id };
      return current.retryAfterSeconds === undefined
        ? INVALID
        : { kind: 'too_soon', retryAfterSeconds: current.retryAfterSeconds };
    }
    const retired = await sessionRepository.findByRetiredHash(tx, oldHash);
    // Unknown: an ordinary 401, no side effect.
    return retired === undefined ? INVALID : { kind: 'retired', sessionId: retired.id };
  }

  async #resolveRetired(
    tx: Transaction,
    oldHash: string,
    app: SessionApp,
    sessionId: string,
  ): Promise<Attempt> {
    // Everything that happens to this family now is serialized by the row lock.
    const locked = await sessionRepository.lockSession(tx, sessionId);
    const graceSeconds = this.settings.graceSeconds[app];
    const standing = await sessionRepository.retiredStanding(tx, oldHash, graceSeconds);
    if (locked === undefined || standing === undefined) return INVALID;
    const decision = decideRetiredToken({
      revoked: locked.revoked,
      live: locked.live,
      operatorActive: locked.operatorActive,
      appMatches: locked.app === app,
      isLatest: standing.isLatest,
      withinGrace: standing.withinGrace,
    });
    if (decision === 'invalid') {
      return locked.idle ? { ...INVALID, idleSession: locked.id } : INVALID;
    }
    if (decision === 'reuse') return this.#revokeForReuse(tx, locked.id);

    const refreshToken = generateRefreshToken();
    const graced = await sessionRepository.rotateUnderLock(tx, {
      sessionId: locked.id,
      expectedCurrentHash: locked.currentHash,
      newHash: hashRefreshToken(refreshToken),
      idleSeconds: this.settings.idleSeconds,
    });
    return graced === undefined ? INVALID : this.#finish(tx, graced, refreshToken, true);
  }

  /**
   * After a rotation, still inside its transaction: the mobile permission check, the access token
   * (an issuer failure rolls the rotation back) and the audit row (an audit failure does too).
   */
  async #finish(
    tx: Transaction,
    rotated: RotatedSession,
    refreshToken: string,
    graceUsed: boolean,
  ): Promise<Attempt> {
    // Removing `mobile.use` ends mobile sessions (ADR 0017): the next mobile refresh is a plain 401.
    if (
      rotated.app === 'manager_mobile' &&
      !(await sessionRepository.hasMobileUse(tx, rotated.operatorId))
    ) {
      await sessionRepository.revoke(tx, { id: rotated.id, reason: 'permission_revoked' });
      await this.audit.record(tx, {
        action: 'operator_session.revoked',
        entity: { type: 'operator_session', id: rotated.id },
        actor: { type: 'system' },
        app: 'server',
        reason: 'permission_revoked',
      });
      return INVALID;
    }
    // A temporary password that was not changed in time ends the session: only an administrator can
    // help now (the contract's rule for change-password, applied here too). The family is revoked
    // in the same transaction as the rotation, so the new token never works.
    if (rotated.temporaryPasswordExpired) {
      await sessionRepository.revoke(tx, { id: rotated.id, reason: 'temporary_password_expired' });
      await this.audit.record(tx, {
        action: 'operator_session.revoked',
        entity: { type: 'operator_session', id: rotated.id },
        actor: { type: 'system' },
        app: 'server',
        reason: 'temporary_password_expired',
      });
      return INVALID;
    }
    const accessToken = await this.issuer.issue({
      sessionId: rotated.id,
      operatorId: rotated.operatorId,
      authVersion: rotated.authVersion,
      app: rotated.app,
      passwordChangeOnly: rotated.mustChangePassword,
    });
    await this.audit.record(tx, {
      action: 'operator_session.refreshed',
      entity: { type: 'operator_session', id: rotated.id },
      actor: { type: 'operator', id: rotated.operatorId },
      app: rotated.app,
      ...(graceUsed ? { changes: { graceUsed: { new: true } } } : {}),
    });
    if (graceUsed) this.#noteGrace(rotated.id, rotated.app);
    return {
      kind: 'rotated',
      sessionId: rotated.id,
      operatorId: rotated.operatorId,
      app: rotated.app,
      refreshToken,
      refreshTokenExpiresAt: rotated.expiresAt,
      accessToken,
      graceUsed,
    };
  }

  /** A per-family count in this process, logged with each grace use: a high rate means trouble. */
  #noteGrace(family: string, app: SessionApp): void {
    if (this.#graceUses.size >= MAX_TRACKED_FAMILIES) this.#graceUses.clear();
    const uses = (this.#graceUses.get(family) ?? 0) + 1;
    this.#graceUses.set(family, uses);
    this.logger.warn(
      { family, app, graceUses: uses },
      'refresh token accepted under the grace rule',
    );
    // Leapfrogging (a thief and the owner alternating inside the window) looks exactly like this.
    if (uses >= GRACE_ALERT_THRESHOLD) {
      this.logger.error(
        { family, app, graceUses: uses, event: 'grace_rate_alert' },
        'one session family keeps using the grace rule: possible stolen refresh token',
      );
    }
  }

  /**
   * Revokes the family and records the reuse. The audit service poisons a transaction when a
   * record fails (P1-11), so the security event cannot share the revoke's transaction without
   * letting an audit failure undo the revoke. The revoke is therefore the transaction's own work
   * and the event is written AFTER it, by `#auditReuse`, in a transaction of its own (login does
   * the same for its failure events). If that write fails, the revoke stays and the failure is
   * logged at error level with the family id. Reconcile query: README, "Sessions and refresh tokens".
   */
  async #revokeForReuse(tx: Transaction, sessionId: string): Promise<Attempt> {
    const revoked = await sessionRepository.revokeFamilyForReuse(tx, sessionId);
    // Already ended (or expired) in the meantime: nothing to revoke and nothing to report.
    if (revoked === undefined) return { kind: 'invalid', reuse: true };
    this.logger.warn({ family: sessionId }, 'refresh token reuse detected, family revoked');
    return { kind: 'invalid', reuse: true, revokedFamily: { sessionId, ...revoked } };
  }

  /** After the revoke committed: the security event, in its own transaction. Never throws. */
  async #auditReuse(family: RevokedFamily): Promise<void> {
    try {
      await this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
        this.audit.record(tx, {
          action: 'operator_session.refresh_reuse_detected',
          entity: { type: 'operator_session', id: family.sessionId },
          actor: { type: 'system' },
          app: family.app,
          changes: { operatorId: { new: family.operatorId } },
        }),
      );
    } catch (err) {
      this.logger.error(
        { err, family: family.sessionId, action: 'operator_session.refresh_reuse_detected' },
        'security event could not be audited',
      );
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Idle sign-out (ADR 0021)
  // ---------------------------------------------------------------------------------------------

  /**
   * Ends idle-expired sessions (all, or one operator's) inside the caller's transaction, with one
   * audit entry for each session this call ended. Writes that could give an idle session its life
   * back (a higher limit, the exemption) call it before they change anything.
   */
  async endIdleSessions(
    tx: Transaction,
    scope: { readonly sessionId?: string; readonly operatorId?: string } = {},
  ): Promise<void> {
    for (const id of await sessionRepository.endIdle(tx, scope)) {
      await this.audit.record(tx, {
        action: 'operator_session.revoked',
        entity: { type: 'operator_session', id },
        actor: { type: 'system' },
        app: 'server',
        reason: 'idle_timeout',
      });
    }
  }

  /**
   * Ends one session that was found idle-expired, in a transaction of its own. Never throws: the
   * request that found it is refused either way.
   */
  async endIdle(sessionId: string): Promise<void> {
    try {
      await this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
        this.endIdleSessions(tx, { sessionId }),
      );
    } catch (err) {
      this.logger.error({ err, family: sessionId }, 'idle session could not be ended');
    }
  }

  /** Where the calling session stands. Changes nothing. */
  async idleState(principal: SessionPrincipal): Promise<IdleState> {
    const state = await this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      (tx) => sessionRepository.idleState(tx, principal),
    );
    return this.#stateOr401(principal, state);
  }

  /** A person used the keyboard or pointer. Not audited, by the contract's exception. */
  async recordActivity(principal: SessionPrincipal): Promise<IdleState> {
    const state = await this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
      sessionRepository.recordActivity(tx, principal),
    );
    return this.#stateOr401(principal, state);
  }

  /** The session ended between the guard and this statement. */
  async #stateOr401(principal: SessionPrincipal, state: IdleState | undefined): Promise<IdleState> {
    if (state !== undefined) return state;
    await this.endIdle(principal.sessionId);
    throw unauthenticated();
  }

  // ---------------------------------------------------------------------------------------------
  // Signing out and revoking
  // ---------------------------------------------------------------------------------------------

  /** The family a refresh token belongs to (current or retired), for the bearer-plus-cookie check. */
  async sessionIdOfRefreshToken(token: string): Promise<string | undefined> {
    if (!isRefreshTokenShape(token)) return undefined;
    const hash = hashRefreshToken(token);
    return this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      async (tx) => {
        const current = await sessionRepository.findByCurrentHash(tx, hash);
        return (current ?? (await sessionRepository.findByRetiredHash(tx, hash)))?.id;
      },
    );
  }

  /** Sign-out with the access token. False when the session had already ended. */
  async signOut(principal: SessionPrincipal): Promise<boolean> {
    return this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      const revoked = await sessionRepository.revoke(tx, {
        id: principal.sessionId,
        reason: 'signed_out',
        operatorId: principal.operatorId,
      });
      if (revoked === undefined) return false;
      await this.audit.record(tx, {
        action: 'operator_session.signed_out',
        entity: { type: 'operator_session', id: principal.sessionId },
        actor: { type: 'operator', id: principal.operatorId },
        app: revoked.app,
      });
      return true;
    });
  }

  /**
   * Sign-out with the web refresh cookie, for when the access token has expired. It never rotates.
   * NOT ROUTED today: the contract marks POST /auth/logout `x-any-operator`, so the permission guard
   * demands an access token first (see the controller). Kept, with tests, for when the contract
   * lets logout take the cookie alone.
   * A token that was already rotated is reuse: the family is revoked and the answer is `invalid`.
   */
  async signOutWithRefreshToken(input: {
    refreshToken: string;
    app: SessionApp;
  }): Promise<boolean> {
    if (!isRefreshTokenShape(input.refreshToken)) return false;
    const hash = hashRefreshToken(input.refreshToken);
    const result = await this.database.withTransaction(
      { isolation: 'read committed' },
      async (tx): Promise<{ signedOut: boolean; revokedFamily?: RevokedFamily }> => {
        const current = await sessionRepository.findByCurrentHash(tx, hash);
        const id = (current ?? (await sessionRepository.findByRetiredHash(tx, hash)))?.id;
        if (id === undefined) return { signedOut: false };
        const locked = await sessionRepository.lockSession(tx, id);
        if (locked === undefined || locked.revoked || !locked.live || locked.app !== input.app) {
          return { signedOut: false };
        }
        // Decided under the lock. A token that was rotated meanwhile is reuse, except the one
        // that the grace rule still accepts (a lost response): that signs out normally.
        if (locked.currentHash !== hash) {
          const standing = await sessionRepository.retiredStanding(
            tx,
            hash,
            this.settings.graceSeconds[input.app],
          );
          const decision = decideRetiredToken({
            revoked: false,
            live: true,
            operatorActive: locked.operatorActive,
            appMatches: true,
            isLatest: standing?.isLatest ?? false,
            withinGrace: standing?.withinGrace ?? false,
          });
          if (decision === 'reuse') {
            const reused = await this.#revokeForReuse(tx, id);
            return {
              signedOut: false,
              ...(reused.kind === 'invalid' && reused.revokedFamily !== undefined
                ? { revokedFamily: reused.revokedFamily }
                : {}),
            };
          }
          if (decision !== 'grace') return { signedOut: false };
        }
        await sessionRepository.revoke(tx, { id, reason: 'signed_out' });
        await this.audit.record(tx, {
          action: 'operator_session.signed_out',
          entity: { type: 'operator_session', id },
          actor: { type: 'operator', id: locked.operatorId },
          app: locked.app,
        });
        return { signedOut: true };
      },
    );
    if (result.revokedFamily !== undefined) await this.#auditReuse(result.revokedFamily);
    return result.signedOut;
  }

  /** Remote sign-out: only the caller's own sessions; any other id is a 404, as an unknown one. */
  async revokeOwn(principal: SessionPrincipal, sessionId: string): Promise<void> {
    await this.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
      const revoked = await sessionRepository.revoke(tx, {
        id: sessionId,
        reason: 'revoked_by_operator',
        operatorId: principal.operatorId,
      });
      if (revoked === undefined) throw notFound();
      await this.audit.record(tx, {
        action: 'operator_session.revoked',
        entity: { type: 'operator_session', id: sessionId },
        actor: { type: 'operator', id: principal.operatorId },
        app: revoked.app,
      });
    });
  }

  /**
   * For operator management (P1-17/P1-18), inside their transaction: ends every live session of an
   * operator, optionally only one app (`permission_revoked` when `mobile.use` is removed). Disabling
   * and password reset do not need it: the database trigger does that.
   */
  async revokeAllOfOperator(
    tx: Transaction,
    input: { operatorId: string; reason: string; app?: SessionApp },
  ): Promise<string[]> {
    // Idle-expired sessions end as such: not under this reason, and not in the caller's count.
    await this.endIdleSessions(tx, { operatorId: input.operatorId });
    return sessionRepository.revokeAllOfOperator(tx, input);
  }

  /**
   * Replaces the operator's password hash inside the caller's transaction (own password change, or
   * the hash upgrade at login), keeping the calling session and ending all the others (database
   * trigger). It locks the operator row first (the same order as disabling), so the caller should do
   * the same BEFORE it verifies anything. `auth_version` rises by itself, which makes every older
   * access token fail the version check: the client refreshes. `clearMustChange` is true for a
   * password change and false for a hash upgrade. Returns the new `auth_version`, or undefined when
   * nothing was changed (the session is not live, the operator is not active, or `expectedHash`
   * no longer matches).
   */
  async changeOwnPassword(
    tx: Transaction,
    input: {
      operatorId: string;
      sessionId: string;
      passwordHash: string;
      expectedHash?: string;
      clearMustChange: boolean;
    },
  ): Promise<{ authVersion: number } | undefined> {
    // Before the database trigger ends the other sessions under `password_changed`.
    await this.endIdleSessions(tx, { operatorId: input.operatorId });
    const authVersion = await sessionRepository.changeOwnPassword(tx, input);
    return authVersion === undefined ? undefined : { authVersion };
  }

  /**
   * Ends one session with a reason, inside the caller's transaction. True when this call ended it;
   * the caller then calls `auditEnded` after the commit, so that a failing audit cannot keep the
   * session alive (as for reuse, see `#revokeForReuse`).
   */
  async endSession(
    tx: Transaction,
    input: { sessionId: string; reason: string },
  ): Promise<boolean> {
    const revoked = await sessionRepository.revoke(tx, {
      id: input.sessionId,
      reason: input.reason,
    });
    return revoked !== undefined;
  }

  /** The security event of a session ended by the server, in its own transaction. Never throws. */
  async auditEnded(input: { sessionId: string; reason: string }): Promise<void> {
    try {
      await this.database.withTransaction({ isolation: 'read committed' }, (tx) =>
        this.audit.record(tx, {
          action: 'operator_session.revoked',
          entity: { type: 'operator_session', id: input.sessionId },
          actor: { type: 'system' },
          app: 'server',
          reason: input.reason,
        }),
      );
    } catch (err) {
      this.logger.error(
        { err, family: input.sessionId, action: 'operator_session.revoked' },
        'security event could not be audited',
      );
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Listing
  // ---------------------------------------------------------------------------------------------

  async listOwn(
    principal: SessionPrincipal,
    query: { cursor?: string; limit: number },
  ): Promise<OwnSessionPage> {
    const after = query.cursor === undefined ? undefined : decodeSessionCursor(query.cursor);
    const rows: OwnSessionRow[] = await this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      (tx) =>
        sessionRepository.listOwn(tx, {
          operatorId: principal.operatorId,
          limit: query.limit + 1,
          ...(after === undefined ? {} : { after }),
        }),
    );
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        app: r.app,
        ...(r.deviceLabel === null ? {} : { deviceLabel: r.deviceLabel }),
        createdAt: r.createdAt,
        lastUsedAt: r.lastUsedAt,
        expiresAt: r.expiresAt,
        absoluteExpiresAt: r.absoluteExpiresAt,
        current: r.id === principal.sessionId,
      })),
      page:
        rows.length > query.limit && last !== undefined
          ? { nextCursor: encodeSessionCursor({ createdAt: last.createdAt, id: last.id }) }
          : {},
    };
  }
}
