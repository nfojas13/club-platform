import type { Transaction } from '../../db/index.js';
import type { SessionApp } from '../../db/session-repository.js';

/**
 * Ports that P1-14 (login, token signing) and P1-11 (audit) implement. They are small on purpose:
 * this module owns the session family and the refresh token, and nothing else.
 */

export const ACCESS_TOKEN_ISSUER = Symbol('ACCESS_TOKEN_ISSUER');
export const ACCESS_TOKEN_VERIFIER = Symbol('ACCESS_TOKEN_VERIFIER');
export const SESSION_AUDIT = Symbol('SESSION_AUDIT');
export const SESSION_SETTINGS = Symbol('SESSION_SETTINGS');

export interface AccessTokenSubject {
  /** The family id: the JWT `sid`. */
  readonly sessionId: string;
  readonly operatorId: string;
  /** The operator's `auth_version` now. A password change makes older tokens fail. */
  readonly authVersion: number;
  readonly app: SessionApp;
}

export interface IssuedAccessToken {
  readonly token: string;
  readonly expiresAt: Date;
}

export interface AccessTokenIssuer {
  issue(subject: AccessTokenSubject): Promise<IssuedAccessToken>;
}

/** The claims of a token whose signature, algorithm, issuer, audience and expiry were verified. */
export interface AccessClaims {
  readonly sessionId: string;
  readonly operatorId: string;
  readonly authVersion: number;
}

export interface AccessTokenVerifier {
  /** Undefined for any token that is not valid. Never throws for bad input. */
  verify(token: string): Promise<AccessClaims | undefined>;
}

export type SessionAuditAction =
  | 'operator_session.refreshed'
  | 'operator_session.refresh_reuse_detected'
  | 'operator_session.signed_out'
  | 'operator_session.revoked'
  | 'operator_session.revoked_all';

export interface SessionAuditEntry {
  readonly action: SessionAuditAction;
  readonly entity: { readonly type: 'operator_session'; readonly id: string };
  /** The signed-in operator, or `system` for a security event that nobody caused (reuse). */
  readonly actor:
    | { readonly type: 'operator'; readonly id: string }
    | { readonly type: 'system'; readonly id?: null };
  readonly app: SessionApp | 'server';
  readonly reason?: string | null;
  /** Field names must be on the action's allow-list; never a token, hash or cookie. */
  readonly changes?: Readonly<Record<string, { readonly old?: unknown; readonly new?: unknown }>>;
}

/** `AuditService.record` of P1-11 has this shape. It must write in the given transaction. */
export interface SessionAuditPort {
  record(tx: Transaction, entry: SessionAuditEntry): Promise<unknown>;
}

export interface SessionSettings {
  /** Idle expiry from the last use. Default 7 days (ADR 0017). */
  readonly idleSeconds: number;
  /** Absolute expiry from creation. Default 30 days. */
  readonly absoluteSeconds: number;
  /**
   * Allowance for a lost response, per app (see `refresh-policy.ts`). Default 5 s for the web
   * (a cookie and one browser round trip) and 10 s for mobile (flaky networks). 0 switches it off.
   * The server refuses to start above 30.
   */
  readonly graceSeconds: Readonly<Record<SessionApp, number>>;
  /**
   * A family rotates at most once per this many seconds; a faster normal rotation gets 429 with
   * Retry-After and the token is not consumed. Default 5. 0 = no limit (tests). Grace rotations are
   * exempt (each retired token can be graced once anyway). Bounds the growth of the retired table.
   */
  readonly minRotationSeconds: number;
  /**
   * How long the per-request session check may be served from memory in this process. Default 0
   * (every request reads the database). At most 5000, the staleness the contract allows.
   */
  readonly authCacheMs: number;
  /** Exact origins (https://host[:port]) that may call the cookie routes. */
  readonly allowedOrigins: readonly string[];
}

export type SessionSettingsInput = Partial<Omit<SessionSettings, 'graceSeconds'>> & {
  readonly graceSeconds?: Partial<Record<SessionApp, number>>;
};

export const MAX_GRACE_SECONDS = 30;

export const DEFAULT_SESSION_SETTINGS: SessionSettings = {
  idleSeconds: 7 * 24 * 3600,
  absoluteSeconds: 30 * 24 * 3600,
  graceSeconds: { manager_web: 5, manager_mobile: 10 },
  minRotationSeconds: 5,
  authCacheMs: 0,
  allowedOrigins: [],
};
