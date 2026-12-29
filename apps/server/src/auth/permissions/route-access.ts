import type { ContractAccess, ContractOperation } from './contract-operations.js';
import { normalizePath } from './contract-operations.js';
import type { AccessMark } from './decorators.js';

/** One route of the running application, with the mark its code declares. */
export interface RegisteredRoute {
  readonly method: string;
  /** Full path, global prefix included. */
  readonly path: string;
  /** For messages: `Controller.handler`. */
  readonly handler: string;
  readonly mark: AccessMark | undefined;
  /** The mark comes from the controller class, not from the method. */
  readonly markOnClass: boolean;
}

export type FindingKind =
  | 'unmarked'
  | 'class_level_public'
  | 'not_in_contract'
  | 'differs_from_contract'
  | 'no_resolver'
  | 'unscoped_record'
  | 'uncovered_parameter'
  | 'list_on_write'
  | 'branchfrom_not_required_on_write';

export interface RouteAccessFinding {
  readonly problem: FindingKind;
  readonly route: string;
  readonly detail: string;
}

export interface RouteAccessInput {
  readonly routes: readonly RegisteredRoute[];
  readonly contract: readonly ContractOperation[];
  readonly hasResolver: (type: string) => boolean;
}

const label = (r: RegisteredRoute) => `${r.method} ${r.path} (${r.handler})`;

const describe = (a: ContractAccess | AccessMark): string => {
  if (a.kind === 'public') return 'public';
  if (a.kind === 'device') return 'device';
  const pw = a.allowedWhilePasswordChange ? ', allowed while a password change is due' : '';
  if (a.kind === 'any-operator') return `any operator${pw}`;
  const any = a.anyBranch === true ? ', any branch' : '';
  return `permission ${a.key} (${a.scope}${any}${pw})`;
};

/** True when the route's mark is exactly the one the contract states. */
function agrees(mark: AccessMark, access: ContractAccess): boolean {
  if (mark.kind === 'public' || access.kind === 'public') return mark.kind === access.kind;
  // No route mark for a PC exists until P2-35, so a route for a device operation is refused.
  if (access.kind === 'device') return false;
  if (mark.allowedWhilePasswordChange !== access.allowedWhilePasswordChange) return false;
  if (mark.kind === 'any-operator' || access.kind === 'any-operator')
    return mark.kind === access.kind;
  return (
    mark.key === access.key &&
    mark.scope === access.scope &&
    (mark.anyBranch === true) === (access.anyBranch === true)
  );
}

const pathParams = (path: string): string[] =>
  [...path.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1] as string);

function scopeFindings(
  route: RegisteredRoute,
  mark: Extract<AccessMark, { kind: 'permission' }>,
  hasResolver: (type: string) => boolean,
): RouteAccessFinding[] {
  const name = label(route);
  const found: RouteAccessFinding[] = [];
  // No record is scoped to a branch; that only the member operations may say so is checked against
  // the contract's operation (`agrees`).
  if (mark.scope !== 'branch-filtered' || mark.anyBranch === true) return found;
  if (mark.list === true && route.method !== 'GET') {
    found.push({
      problem: 'list_on_write',
      route: name,
      detail:
        'is declared list:true but is not a GET; a write must name its branch (resources or branchFrom)',
    });
  }
  if (
    mark.branchFrom !== undefined &&
    route.method !== 'GET' &&
    mark.branchFrom.required !== true
  ) {
    found.push({
      problem: 'branchfrom_not_required_on_write',
      route: name,
      detail:
        'is a write whose branchFrom is not required: without a branch id the guard would let it through unscoped',
    });
  }
  const params = pathParams(route.path);
  const covered = new Set((mark.resources ?? []).map((r) => r.param));
  if (mark.resources === undefined && params.length > 0) {
    found.push({
      problem: 'unscoped_record',
      route: name,
      detail: `is branch-filtered and has path parameters (${params.join(', ')}) but names no resource to read their branch from`,
    });
  }
  const uncovered = params.filter((p) => !covered.has(p));
  if (mark.resources !== undefined && uncovered.length > 0) {
    found.push({
      problem: 'uncovered_parameter',
      route: name,
      detail: `has path parameters (${uncovered.join(', ')}) that no resource declaration covers`,
    });
  }
  const types = [
    ...(mark.resources ?? []).map((r) => r.type),
    ...(mark.branchFrom ? [mark.branchFrom.type] : []),
  ];
  for (const type of types) {
    if (!hasResolver(type)) {
      found.push({
        problem: 'no_resolver',
        route: name,
        detail: `needs a BranchResolver for "${type}", and none is registered`,
      });
    }
  }
  return found;
}

/** Pure check of the registered routes against the contract. An empty result means they agree. */
export function checkRouteAccess(input: RouteAccessInput): RouteAccessFinding[] {
  const byKey = new Map(input.contract.map((op) => [`${op.method} ${op.path}`, op]));
  const findings: RouteAccessFinding[] = [];
  for (const route of input.routes) {
    const name = label(route);
    const { mark } = route;
    if (mark === undefined) {
      findings.push({
        problem: 'unmarked',
        route: name,
        detail: 'has no @RequirePermission, @AnyOperator or @Public',
      });
      continue;
    }
    if (mark.kind === 'public' && route.markOnClass) {
      findings.push({
        problem: 'class_level_public',
        route: name,
        detail: 'is public through its controller class; put @Public() on each method',
      });
    }
    if (mark.kind === 'permission') findings.push(...scopeFindings(route, mark, input.hasResolver));
    const operation = byKey.get(`${route.method} ${normalizePath(route.path)}`);
    if (operation === undefined) {
      findings.push({
        problem: 'not_in_contract',
        route: name,
        detail: 'is not an operation of the contract',
      });
    } else if (!agrees(mark, operation.access)) {
      findings.push({
        problem: 'differs_from_contract',
        route: name,
        detail: `is ${describe(mark)} but the contract says ${describe(operation.access)} (${operation.operationId})`,
      });
    }
  }
  return findings;
}

/** Contract operations that no route implements yet. Informational until all phases are built. */
export function unimplementedOperations(
  routes: readonly RegisteredRoute[],
  contract: readonly ContractOperation[],
): ContractOperation[] {
  const present = new Set(routes.map((r) => `${r.method} ${normalizePath(r.path)}`));
  return contract.filter((op) => !present.has(`${op.method} ${op.path}`));
}
