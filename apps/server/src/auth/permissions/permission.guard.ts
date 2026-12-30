import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Logger } from 'pino';
import { ProblemCodes, ProblemException, notFound } from '../../common/errors/problem.js';
import { LOGGER } from '../../common/tokens.js';
import { BranchResolverRegistry, type BranchRef } from './branch-resolvers.js';
import { ACCESS_METADATA, type AccessMark } from './decorators.js';
import { DeviceSourceRegistry, type DeviceRequest } from './device-source.js';
import { PermissionService, type PermissionSnapshot } from './permission.service.js';
import {
  PRINCIPAL_SOURCE,
  type AccessRequest,
  type CallerContext,
  type PrincipalSource,
} from './principal.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Fixed texts: no ids, no SQL, nothing about the record.
const unauthenticated = () =>
  new ProblemException(401, ProblemCodes.unauthenticated, 'Sign in to continue.');
const forbidden = () =>
  new ProblemException(403, ProblemCodes.forbidden, 'You do not have permission for this.');

const invalidField = (field: string, code: string) =>
  new ProblemException(400, ProblemCodes.validationFailed, 'The request is not valid.', [
    { pointer: `/${field}`, code },
  ]);

type PermissionMark = Extract<AccessMark, { kind: 'permission' }>;

/**
 * Global guard: the single place where an operator's access is decided (HTTP only; any other
 * transport is denied unless its handler is explicitly public, and needs a guard of its own).
 *
 * Order of answers, so that nothing about a record leaks:
 *  1. No valid sign-in, a disabled operator, an outdated token or a dead session: 401.
 *  2. A temporary password that must be changed (403 `password_change_required`) or has expired
 *     (403 `temporary_password_expired`): only the routes the contract allows stay open.
 *  3. The operator lacks the key everywhere (or, for organization scope, in an all-branches
 *     assignment): 403. This depends on the operator alone, never on the record, so it reveals
 *     nothing about any record. Therefore 403 wins when both 403 and 404 would apply.
 *  4. The operator holds the key somewhere, but the record does not exist or lies in a branch where
 *     they do not hold it: 404, the same response for both. A malformed id gets the same 404 (it
 *     skips the lookup; that timing difference is accepted: such an id is never a valid record).
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(PermissionService) private readonly permissions: PermissionService,
    @Inject(BranchResolverRegistry) private readonly resolvers: BranchResolverRegistry,
    @Inject(PRINCIPAL_SOURCE) private readonly principals: PrincipalSource,
    @Inject(LOGGER) private readonly logger: Logger,
    /** Left out: every device route is refused. */
    @Inject(DeviceSourceRegistry) private readonly devices?: DeviceSourceRegistry,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const mark = this.reflector.getAllAndOverride<AccessMark | undefined>(ACCESS_METADATA, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (context.getType() !== 'http') return mark?.kind === 'public';
    if (mark?.kind === 'public') return true;
    if (mark === undefined || !this.permissions.available) {
      // The start-up check makes an unmarked route unreachable; a process without a database cannot
      // decide anything but public routes. Deny either way.
      this.logger.error({ handler: context.getHandler().name }, 'access denied: no way to decide');
      throw forbidden();
    }

    // A PC: its own audience, decided by its own source. An operator token means nothing here.
    if (mark.kind === 'device') {
      const pc = context.switchToHttp().getRequest<DeviceRequest>();
      const device = await this.devices?.deviceOf(pc);
      if (device === undefined) throw unauthenticated();
      pc.device = device;
      return true;
    }

    const request = context.switchToHttp().getRequest<AccessRequest>();
    const principal = await this.principals.principalOf(request);
    if (principal === undefined) throw unauthenticated();
    const snapshot = await this.permissions.loadFor(principal);
    if (snapshot === undefined) throw unauthenticated();

    const handledByRoute = mark.kind === 'any-operator' && mark.handlesExpiredPassword === true;
    if (snapshot.password.expired && !handledByRoute) {
      throw new ProblemException(
        403,
        ProblemCodes.temporaryPasswordExpired,
        'The temporary password has expired. Ask an administrator for a new one.',
      );
    }
    if (snapshot.password.changeRequired && !mark.allowedWhilePasswordChange) {
      throw new ProblemException(
        403,
        ProblemCodes.passwordChangeRequired,
        'Change your password to continue.',
      );
    }

    let caller: CallerContext = { principal, permissions: snapshot };
    if (mark.kind === 'permission') {
      const target = await this.authorize(mark, snapshot, request);
      if (target !== undefined) {
        caller = {
          ...caller,
          branchId: target.branchId,
          ...(target.archived === true ? { branchArchived: true } : {}),
        };
      }
    }
    request.caller = caller;
    return true;
  }

  /** Throws 403 or 404; returns the stored target's branch when the route names a target. */
  private async authorize(
    mark: PermissionMark,
    snapshot: PermissionSnapshot,
    request: AccessRequest,
  ): Promise<BranchRef | undefined> {
    if (mark.scope === 'organization') {
      if (!snapshot.has(mark.key, null)) throw forbidden();
      return undefined;
    }
    if (!snapshot.holdsAnywhere(mark.key)) throw forbidden();
    // ADR 0027: members belong to the club, so the record's branch does not matter.
    if (mark.anyBranch === true) return undefined;

    if (mark.resources !== undefined) {
      const params: unknown[] = mark.resources.map(
        (r) => (request.params as Record<string, unknown>)[r.param],
      );
      // Look up every record before deciding, so that the work does not tell which one failed.
      const branches = await Promise.all(
        mark.resources.map((r, i) => this.branchOf(r.type, params[i])),
      );
      return this.permittedBranch(mark, snapshot, branches);
    }
    if (mark.branchFrom !== undefined) {
      const { source, field, type, required } = mark.branchFrom;
      const bag = (source === 'body' ? request.body : request.query) as unknown;
      const value =
        typeof bag === 'object' && bag !== null
          ? (bag as Record<string, unknown>)[field]
          : undefined;
      if (value === undefined || value === '') {
        if (required === true) throw invalidField(field, 'required');
        return undefined;
      }
      // In a body it is a field like any other and is reported as one. A query stays a 404.
      if (source === 'body' && (typeof value !== 'string' || !UUID.test(value))) {
        throw invalidField(field, typeof value === 'string' ? 'invalid_format' : 'invalid_type');
      }
      return this.permittedBranch(mark, snapshot, [await this.branchOf(type, value)]);
    }
    // `list`: the handler filters with branchesFor.
    return undefined;
  }

  private async branchOf(type: string, raw: unknown): Promise<BranchRef | undefined> {
    if (typeof raw !== 'string' || !UUID.test(raw)) return undefined;
    return this.resolvers.branchOf(type, raw.toLowerCase());
  }

  /** Every target must exist, lie in one branch, and hold the key there; otherwise 404. */
  private permittedBranch(
    mark: PermissionMark,
    snapshot: PermissionSnapshot,
    branches: readonly (BranchRef | undefined)[],
  ): BranchRef {
    const [first] = branches;
    if (
      first === undefined ||
      branches.some((b) => b?.branchId !== first.branchId) ||
      !snapshot.has(mark.key, first.branchId)
    ) {
      throw notFound();
    }
    return { branchId: first.branchId, archived: branches.some((b) => b?.archived === true) };
  }
}

/** The caller of a route that passed the guard: principal, permissions and the target's branch. */
export const Caller = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const { caller } = context.switchToHttp().getRequest<AccessRequest>();
  if (caller === undefined) throw new Error('@Caller() used on a route without a signed-in caller');
  return caller;
});
