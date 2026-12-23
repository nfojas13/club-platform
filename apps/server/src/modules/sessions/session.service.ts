import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import { notFound } from '../../common/errors/problem.js';
import { LOGGER } from '../../common/tokens.js';
import { Database, type Transaction } from '../../db/index.js';
import {
  sessionRepository,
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
  type AccessClaims,
  type AccessTokenIssuer,
  type AccessTokenSubject,
  type IssuedAccessToken,
  type SessionAuditPort,
  type SessionSettings,
} from './sessions.tokens.js';

export interface AuthenticatedOperator {
  readonly operatorId: string;
  readonly sessionId: string;
  readonly app: SessionApp;
  readonly authVersion: number;
  readonly mustChangePassword: boolean;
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
  /** The same moment as seconds from now, by the database clock: the cookie's Max-Age. */
  readonly refreshTokenMaxAgeSeconds: number;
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
  readonly refreshTokenMaxAgeSeconds: number;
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

type Attempt =
  | RefreshedTokens
  /** `sessionId` names a family this attempt revoked (its cache entry must go). */
  | (InvalidToken & { readonly sessionId?: string })
  | RotatedTooSoon
  /** The presented token was replaced earlier: the second step decides grace or reuse. */
  | { readonly kind: 'retired'; readonly sessionId: string };

const INVALID: InvalidToken = { kind: 'invalid', reuse: false };
const MAX_CACHE_ENTRIES = 10_000;
const MAX_TRACKED_FAMILIES = 10_000;
/** One family accepting this many graces is not a lost response any more: alert. */
const GRACE_ALERT_THRESHOLD = 3;

interface CacheEntry {
  readonly authVersion: number;
  readonly operatorId: string;
  readonly value: AuthenticatedOperator;
  readonly until: number;
}

@Injectable()
export class SessionService {
  readonly #cache = new Map<string, CacheEntry>();
  readonly #graceUses = new Map<string, number>();
  readonly #now: () => number = Date.now;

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
   * Login (P1-14) calls this inside its own transaction, after the password is verified, and
   * audits `operator.login_succeeded` there. It is the only place that makes a family.
   */
  async createFamily(
    tx: Transaction,
    input: { operatorId: string; app: SessionApp; deviceLabel?: string | null },
  ): Promise<NewFamily> {
    const sessionId = randomUUID();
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
      refreshTokenMaxAgeSeconds: row.expiresInSeconds,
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

  #settle(attempt: Attempt): RefreshOutcome {
    if (attempt.kind === 'retired') return INVALID;
    if (attempt.kind === 'invalid') {
      if (attempt.sessionId !== undefined) this.#cache.delete(attempt.sessionId);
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
    if (decision === 'invalid') return INVALID;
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
      // Settled after the commit: the next request of the revoked session must not be served from the cache.
      return { kind: 'invalid', reuse: false, sessionId: rotated.id };
    }
    const accessToken = await this.issuer.issue({
      sessionId: rotated.id,
      operatorId: rotated.operatorId,
      authVersion: rotated.authVersion,
      app: rotated.app,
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
      refreshTokenMaxAgeSeconds: rotated.expiresInSeconds,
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
   * Revokes the family and writes the security event IN THE SAME transaction, inside a savepoint.
   * If the audit fails, only the audit is rolled back to the savepoint: the revoke still commits and
   * the failure is logged at error level with the family id, so a failing audit can neither undo the
   * revoke nor go unnoticed. (Reconcile query: README, "Sessions and refresh tokens".)
   */
  async #revokeForReuse(tx: Transaction, sessionId: string): Promise<Attempt> {
    const revoked = await sessionRepository.revokeFamilyForReuse(tx, sessionId);
    if (revoked === undefined) return { kind: 'invalid', reuse: true };
    this.logger.warn({ family: sessionId }, 'refresh token reuse detected, family revoked');
    await sessionRepository.savepoint(tx);
    try {
      await this.audit.record(tx, {
        action: 'operator_session.refresh_reuse_detected',
        entity: { type: 'operator_session', id: sessionId },
        actor: { type: 'system' },
        app: revoked.app,
        changes: { operatorId: { new: revoked.operatorId } },
      });
      await sessionRepository.releaseSavepoint(tx);
    } catch (err) {
      await sessionRepository.rollbackToSavepoint(tx);
      this.logger.error(
        { err, family: sessionId, action: 'operator_session.refresh_reuse_detected' },
        'security event could not be audited',
      );
    }
    return { kind: 'invalid', reuse: true, sessionId };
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
  async signOut(principal: AuthenticatedOperator): Promise<boolean> {
    const done = await this.database.withTransaction(
      { isolation: 'read committed' },
      async (tx) => {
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
          app: principal.app,
        });
        return true;
      },
    );
    this.#cache.delete(principal.sessionId);
    return done;
  }

  /**
   * Sign-out with the web refresh cookie, for when the access token has expired. It never rotates.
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
      async (tx): Promise<{ signedOut: boolean; id?: string }> => {
        const current = await sessionRepository.findByCurrentHash(tx, hash);
        const id = (current ?? (await sessionRepository.findByRetiredHash(tx, hash)))?.id;
        if (id === undefined) return { signedOut: false };
        const locked = await sessionRepository.lockSession(tx, id);
        if (locked === undefined || locked.revoked || !locked.live || locked.app !== input.app) {
          return { signedOut: false, id };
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
          if (decision === 'reuse') await this.#revokeForReuse(tx, id);
          if (decision !== 'grace') return { signedOut: false, id };
        }
        await sessionRepository.revoke(tx, { id, reason: 'signed_out' });
        await this.audit.record(tx, {
          action: 'operator_session.signed_out',
          entity: { type: 'operator_session', id },
          actor: { type: 'operator', id: locked.operatorId },
          app: locked.app,
        });
        return { signedOut: true, id };
      },
    );
    if (result.id !== undefined) this.#cache.delete(result.id);
    return result.signedOut;
  }

  /** Remote sign-out: only the caller's own sessions; any other id is a 404, as an unknown one. */
  async revokeOwn(principal: AuthenticatedOperator, sessionId: string): Promise<void> {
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
    this.#cache.delete(sessionId);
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
    const ids = await sessionRepository.revokeAllOfOperator(tx, input);
    this.#cache.clear();
    return ids;
  }

  /**
   * Own password change, inside P1-14's transaction after it checked the current password. Keeps
   * the calling session, ends all the others (database trigger) and returns the new `auth_version`:
   * the caller must then issue a new access token for the calling session with it, because every
   * older access token fails the version check.
   */
  async changeOwnPassword(
    tx: Transaction,
    input: { operatorId: string; sessionId: string; passwordHash: string },
  ): Promise<{ authVersion: number } | undefined> {
    const authVersion = await sessionRepository.changeOwnPassword(tx, input);
    this.#cache.clear();
    return authVersion === undefined ? undefined : { authVersion };
  }

  // ---------------------------------------------------------------------------------------------
  // Listing and the per-request check
  // ---------------------------------------------------------------------------------------------

  async listOwn(
    principal: AuthenticatedOperator,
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

  /** For modules that end sessions or change `auth_version` themselves (P1-17): call it in the same request, after commit. */
  invalidateAuthCache(sessionId?: string): void {
    if (sessionId === undefined) this.#cache.clear();
    else this.#cache.delete(sessionId);
  }

  /**
   * The check every authenticated request makes: the session is not revoked or expired, the
   * operator is active, and `auth_version` is the one in the token. Cost: one SELECT with two
   * primary-key lookups, run through `Database.withTransaction` (read only), so on the wire it is
   * BEGIN, SELECT, COMMIT: three round trips, about 0.5 ms on the same host. A single-statement
   * read on `Database` would remove two of them (proposed follow-up). `authCacheMs` > 0 serves a
   * positive answer from this process's memory for at most that long (hard limit 5 s): a revocation
   * made by another API process then takes effect up to that much later. A revocation made through
   * THIS service clears the entry at once; a disable, reset or role change made by another module
   * in this process does NOT, unless that module calls `invalidateAuthCache()`. Default 0: no
   * cache, no staleness.
   */
  async authenticate(claims: AccessClaims): Promise<AuthenticatedOperator | undefined> {
    const ttl = Math.min(Math.max(this.settings.authCacheMs, 0), 5000);
    const now = this.#now();
    if (ttl > 0) {
      const hit = this.#cache.get(claims.sessionId);
      if (
        hit !== undefined &&
        hit.until > now &&
        hit.authVersion === claims.authVersion &&
        hit.operatorId === claims.operatorId
      ) {
        return hit.value;
      }
    }
    const auth = await this.database.withTransaction(
      { isolation: 'read committed', readOnly: true },
      (tx) => sessionRepository.authenticate(tx, claims),
    );
    if (auth === undefined) {
      this.#cache.delete(claims.sessionId);
      return undefined;
    }
    const value: AuthenticatedOperator = { ...auth, sessionId: claims.sessionId };
    if (ttl > 0) {
      if (this.#cache.size >= MAX_CACHE_ENTRIES) this.#cache.clear();
      this.#cache.set(claims.sessionId, {
        authVersion: claims.authVersion,
        operatorId: claims.operatorId,
        value,
        until: now + ttl,
      });
    }
    return value;
  }
}
