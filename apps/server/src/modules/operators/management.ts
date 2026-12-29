import type { PermissionKey } from '@club/contracts';
import type { PermissionService, PermissionSnapshot } from '../../auth/permissions/index.js';
import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';
import { lockManagement, type Transaction } from '../../db/index.js';
import { operatorAdminRepository as repo } from '../../db/operator-admin-repository.js';
import type { AuditContext } from '../audit/index.js';
import { auditContextForCaller } from '../auth/index.js';

/** The verified principal of the request (from `@Caller()`): who, which session, which token version. */
export interface CallerRef {
  readonly operatorId: string;
  readonly sessionId: string;
  readonly authVersion: number;
}

/** The caller as the database says they are now, read under the locks of this transaction. */
export interface Actor {
  /** The canonical id of the operator row. */
  readonly id: string;
  readonly snapshot: PermissionSnapshot;
  /** The app of the caller's session. */
  readonly app: 'manager_web' | 'manager_mobile';
  readonly audit: AuditContext;
}

const problem = (status: number, code: string, detail: string): ProblemException =>
  new ProblemException(status, code, detail);

/**
 * The start of every management write (operators and permission sets), in this order (see
 * `lockManagement` for the whole lock order): the management lock; the caller's operator row,
 * session, `auth_version`, sets and items, read again under FOR SHARE locks. A caller whose session
 * ended, whose `auth_version` moved, who is disabled, or who must change their password, is refused
 * here, even if the guard let the request in a moment ago. `required` is held for all branches, or,
 * with a `branchId` (a branch-filtered write), for that branch; a caller who holds it only
 * elsewhere gets the 404 of the guard.
 */
export async function beginManagement(
  tx: Transaction,
  permissions: PermissionService,
  caller: CallerRef,
  required: PermissionKey,
  branchId: string | null = null,
): Promise<Actor> {
  await lockManagement(tx);
  const actor = await loadActor(tx, permissions, caller);
  if (!actor.snapshot.has(required, branchId)) {
    if (branchId !== null && actor.snapshot.holdsAnywhere(required)) {
      throw problem(404, ProblemCodes.notFound, 'Not found.');
    }
    throw problem(403, ProblemCodes.forbidden, 'You do not have permission to do this.');
  }
  return actor;
}

/**
 * The caller as the database says they are now, under FOR SHARE locks (`loadForUpdateIn`), without
 * the management lock and without a permission check: the caller of this function decides. For
 * writes that do not change who may do what, such as members (P2-09).
 */
export async function loadActor(
  tx: Transaction,
  permissions: PermissionService,
  caller: CallerRef,
): Promise<Actor> {
  const snapshot = await permissions.loadForUpdateIn(tx, caller.operatorId, {
    authVersion: caller.authVersion,
    sessionId: caller.sessionId,
  });
  if (snapshot === undefined) {
    throw problem(401, ProblemCodes.unauthenticated, 'Authentication required.');
  }
  if (snapshot.password.expired) {
    throw problem(
      403,
      ProblemCodes.temporaryPasswordExpired,
      'The temporary password has expired. Ask an administrator for a new one.',
    );
  }
  if (snapshot.password.changeRequired) {
    throw problem(403, ProblemCodes.passwordChangeRequired, 'Change your password to continue.');
  }
  const app = await repo.sessionApp(tx, caller.sessionId);
  if (app === undefined) {
    throw problem(401, ProblemCodes.unauthenticated, 'Authentication required.');
  }
  return {
    id: snapshot.operatorId,
    snapshot,
    app,
    audit: auditContextForCaller({ operatorId: snapshot.operatorId, app }),
  };
}
