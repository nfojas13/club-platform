import { SetMetadata, type CustomDecorator } from '@nestjs/common';
import { PERMISSION_KEYS, type PermissionKey } from '@club/contracts';

/**
 * Every route says who may call it, with exactly one of these decorators on the METHOD (a
 * class-level `@Public()` is refused at start-up; the method wins over the class otherwise). The
 * start-up check refuses a route without one, and a route whose mark differs from the contract's
 * `x-public`, `x-any-operator`, `x-required-permission`, `x-permission-scope` and
 * `x-allowed-while-password-change`.
 */

/** A record a route works on: its branch is read from the database, never from the client. */
export interface ResourceRef {
  /** Names a BranchResolver registered by the module that owns the records. */
  readonly type: string;
  /** The path parameter that holds the record id. */
  readonly param: string;
}

/**
 * A branch id the client names in the body or query (a create, or a filter). It is a target, not
 * an authority: the guard resolves it through the `type` resolver (so it must exist) and applies
 * the same 403/404 rules as for a path record. Without `required`, a missing value passes and the
 * handler must then filter with `branchesFor`.
 */
export interface BranchFrom {
  readonly source: 'body' | 'query';
  readonly field: string;
  /** Resolver type that maps the id to its branch (`branch` returns the branch itself). */
  readonly type: string;
  readonly required?: boolean;
}

/**
 * `organization`: the key must be held in an all-branches assignment.
 * `branch-filtered`: the key must be held in at least one assignment, and the route declares how
 * it is scoped, exactly one of: `resources` (records in the path; the key is needed in their
 * branch, all in one branch), `branchFrom` (a branch id in body or query) or `list: true` (the
 * handler filters with `caller.permissions.branchesFor`). Only the member operations of ADR 0027
 * declare `anyBranch: true` instead: the key held in any branch reaches a record of every branch.
 */
export type PermissionScope = 'organization' | 'branch-filtered';

export type AccessMark =
  | { readonly kind: 'public' }
  /** A PC with a device token, never an operator. */
  | { readonly kind: 'device' }
  | {
      readonly kind: 'any-operator';
      readonly allowedWhilePasswordChange: boolean;
      /** The handler itself refuses an expired temporary password, and ends the session. */
      readonly handlesExpiredPassword?: boolean;
    }
  | {
      readonly kind: 'permission';
      readonly key: PermissionKey;
      readonly scope: PermissionScope;
      readonly allowedWhilePasswordChange: boolean;
      readonly resources?: readonly ResourceRef[];
      readonly branchFrom?: BranchFrom;
      readonly list?: boolean;
      /** ADR 0027: held in any branch is enough for every record. Member operations only. */
      readonly anyBranch?: boolean;
    };

export const ACCESS_METADATA = 'club:access';

export interface RequirePermissionOptions {
  readonly resources?: readonly ResourceRef[];
  readonly branchFrom?: BranchFrom;
  readonly list?: true;
  /** Only for the operations in `ANY_BRANCH_OPERATIONS`. */
  readonly anyBranch?: true;
  /** Only for the routes the contract marks `x-allowed-while-password-change`. */
  readonly allowedWhilePasswordChange?: true;
}

/** No sign-in needed. Only for the routes the contract marks `x-public`. Method level only. */
export const Public = (): CustomDecorator => SetMetadata(ACCESS_METADATA, { kind: 'public' });

/** A PC with a device token. Only for the routes the contract marks `x-device`. */
export const DeviceOnly = (): CustomDecorator => SetMetadata(ACCESS_METADATA, { kind: 'device' });

/**
 * Any signed-in, active operator, for their own data only (`x-any-operator`).
 * `handlesExpiredPassword` is for change-password only: the guard lets an expired temporary
 * password through, and the handler MUST refuse it (the contract also ends the session there).
 */
export const AnyOperator = (
  options: {
    readonly allowedWhilePasswordChange?: true;
    readonly handlesExpiredPassword?: true;
  } = {},
): CustomDecorator =>
  SetMetadata(ACCESS_METADATA, {
    kind: 'any-operator',
    allowedWhilePasswordChange: options.allowedWhilePasswordChange === true,
    handlesExpiredPassword: options.handlesExpiredPassword === true,
  });

export function RequirePermission(
  key: PermissionKey,
  scope: PermissionScope,
  options: RequirePermissionOptions = {},
): CustomDecorator {
  // A mistake here is a programming error: the process must not start.
  if (!(PERMISSION_KEYS as readonly string[]).includes(key)) {
    throw new TypeError(`RequirePermission: unknown permission key "${key}"`);
  }
  const declared = [
    options.resources !== undefined && options.resources.length > 0,
    options.branchFrom !== undefined,
    options.list === true,
    options.anyBranch === true,
  ].filter(Boolean).length;
  if (scope === 'organization' && declared > 0) {
    throw new TypeError(
      `RequirePermission(${key}): resources, branchFrom, list and anyBranch need branch-filtered`,
    );
  }
  if (scope === 'branch-filtered' && declared !== 1) {
    throw new TypeError(
      `RequirePermission(${key}): a branch-filtered route declares exactly one of resources, branchFrom, list or anyBranch`,
    );
  }
  const mark: AccessMark = {
    kind: 'permission',
    key,
    scope,
    allowedWhilePasswordChange: options.allowedWhilePasswordChange === true,
    ...(options.resources === undefined ? {} : { resources: options.resources }),
    ...(options.branchFrom === undefined ? {} : { branchFrom: options.branchFrom }),
    ...(options.list === true ? { list: true } : {}),
    ...(options.anyBranch === true ? { anyBranch: true } : {}),
  };
  return SetMetadata(ACCESS_METADATA, mark);
}
