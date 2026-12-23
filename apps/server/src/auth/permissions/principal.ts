import type { Request } from 'express';
// The leaf file, not the module index: the index imports this folder's decorators, which would make a
// load-time cycle. The leaf imports nothing from here at run time (types only).
// eslint-disable-next-line club/import-boundaries -- see above
import { AccessTokenPrincipalSource } from '../../modules/auth/access-token-principal.source.js';
import type { PermissionSnapshot } from './permission.service.js';

/**
 * Who the access token names, as the authentication step (P1-15) resolved it. Only identity: what
 * the operator may do is read from the database on each request, never from the token.
 */
export interface AuthenticatedPrincipal {
  readonly operatorId: string;
  /** The `operator_sessions` row the token names; the guard checks that it is still live. */
  readonly sessionId: string;
  /** `operators.auth_version` the token was issued with. */
  readonly authVersion: number;
}

/**
 * Supplies the principal of a request, or undefined when there is none.
 *
 * P1-15 plugs in here: its implementation MUST verify the access token's signature, audience and
 * expiry on every request and take the identity only from the verified token. It must never read
 * the principal from a header, a query parameter or an earlier middleware's property. Pass the class to
 * `createApiApp(config, logger, modules, { principalSource })`. The guard itself then checks that
 * the operator is active, the `auth_version` matches and the session row is live.
 *
 * In production only a class on the allow-list behind `isProductionPrincipalSource` may run. Pass the modules that
 * provide its dependencies in `AccessControlModuleOptions.imports`.
 */
export interface PrincipalSource {
  principalOf(request: Request): Promise<AuthenticatedPrincipal | undefined>;
}

export const PRINCIPAL_SOURCE = Symbol('PRINCIPAL_SOURCE');

/** What a controller gets from `@Caller()` on a route that passed the guard. */
export interface CallerContext {
  readonly principal: AuthenticatedPrincipal;
  readonly permissions: PermissionSnapshot;
  /**
   * The branch of the stored target record (or the resolved branchFrom), when the route names one.
   * Handlers must use it in their queries (`WHERE branch_id = caller.branchId`), not a branch id
   * from the request.
   */
  readonly branchId?: string;
  /** Set when the resolver knows the branch is archived. The guard does not refuse on it: handlers must refuse writes. */
  readonly branchArchived?: boolean;
}

export interface AccessRequest extends Request {
  caller?: CallerContext;
}

/** Fail-closed source: nobody is signed in. What the API uses until the access-token step exists. */
export class NoPrincipalSource implements PrincipalSource {
  principalOf(): Promise<AuthenticatedPrincipal | undefined> {
    return Promise.resolve(undefined);
  }
}

/**
 * The only principal sources a production process may run. P1-15 adds its token-verifying class
 * here, in code review, on purpose. Anything else (a header-driven test source, a stub) stops the
 * start when NODE_ENV is production.
 */
/**
 * Built on each call, not at load time: the token-verifying class comes from a module that imports
 * this one. Nothing outside this function can add to the list.
 */
function productionSources(): readonly unknown[] {
  return Object.freeze([
    NoPrincipalSource,
    // Verifies the access token's signature, audience and expiry. P1-15 (refresh, logout, sessions)
    // needs no other source: those routes are public or use this one through the guard.
    AccessTokenPrincipalSource,
  ]);
}

/** True for a class on the production allow-list (a private list: nothing can add to it at run time). */
export function isProductionPrincipalSource(source: unknown): boolean {
  return productionSources().includes(source);
}
