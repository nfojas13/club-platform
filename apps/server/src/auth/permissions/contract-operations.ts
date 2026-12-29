import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { PERMISSION_KEYS, type PermissionKey } from '@club/contracts';
import { ANY_BRANCH_OPERATIONS } from './any-branch-operations.js';
import type { PermissionScope } from './decorators.js';
import { PLANNED_OPERATIONS } from './planned-operations.js';

/** What the contract says about who may call one operation. */
export type ContractAccess =
  | { readonly kind: 'public' }
  /** A PC (`x-device`), never an operator. */
  | { readonly kind: 'device'; readonly allowedWhilePasswordChange: false }
  | { readonly kind: 'any-operator'; readonly allowedWhilePasswordChange: boolean }
  | {
      readonly kind: 'permission';
      readonly key: PermissionKey;
      readonly scope: PermissionScope;
      readonly allowedWhilePasswordChange: boolean;
      /** Held in any branch is enough for every record (ADR 0027). */
      readonly anyBranch?: boolean;
    };

export interface ContractOperation {
  readonly method: string;
  /** Full path with the server base, `{x}` for every parameter. */
  readonly path: string;
  readonly operationId: string;
  readonly access: ContractAccess;
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

/** `/a/{id}/b` and `/a/:id/b` become `/a/{}/b`, so parameter names do not matter. */
export const normalizePath = (path: string): string =>
  path
    .replace(/\/{2,}/g, '/')
    .replace(/(.)\/+$/, '$1')
    .replace(/\{[^}]*\}|:[A-Za-z_][A-Za-z0-9_]*/g, '{}');

interface OpenApiLike {
  readonly servers?: readonly { readonly url?: string }[];
  readonly paths?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

function accessOf(operationId: string, op: Record<string, unknown>): ContractAccess {
  const marks = [
    op['x-public'] === true,
    op['x-any-operator'] === true,
    op['x-required-permission'] !== undefined,
    op['x-device'] === true,
  ].filter(Boolean).length;
  if (marks !== 1) throw new Error(`Contract operation ${operationId} has ${marks} access marks`);
  const allowedWhilePasswordChange = op['x-allowed-while-password-change'] === true;
  if (op['x-public'] === true) return { kind: 'public' };
  if (op['x-device'] === true) return { kind: 'device', allowedWhilePasswordChange: false };
  if (op['x-any-operator'] === true) return { kind: 'any-operator', allowedWhilePasswordChange };
  const key = op['x-required-permission'];
  const scope = op['x-permission-scope'];
  if (typeof key !== 'string' || !(PERMISSION_KEYS as readonly string[]).includes(key)) {
    throw new Error(`Contract operation ${operationId} names an unknown permission`);
  }
  if (scope !== 'organization' && scope !== 'branch-filtered') {
    throw new Error(`Contract operation ${operationId} has no valid x-permission-scope`);
  }
  return {
    kind: 'permission',
    key: key as PermissionKey,
    scope,
    allowedWhilePasswordChange,
    ...(ANY_BRANCH_OPERATIONS.has(operationId) ? { anyBranch: true } : {}),
  };
}

export function operationsOf(
  document: OpenApiLike,
  planned: ReadonlySet<string> = new Set(),
): ContractOperation[] {
  const base = document.servers?.[0]?.url ?? '';
  const operations: ContractOperation[] = [];
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    for (const method of METHODS) {
      const op = item[method] as Record<string, unknown> | undefined;
      if (op === undefined) continue;
      const operationId = typeof op.operationId === 'string' ? op.operationId : `${method} ${path}`;
      if (planned.has(operationId)) continue;
      operations.push({
        method: method.toUpperCase(),
        path: normalizePath(`${base}${path}`),
        operationId,
        access: accessOf(operationId, op),
      });
    }
  }
  return operations;
}

/**
 * Reads the contract package's generated OpenAPI document, the single source of truth. Planned
 * operations are left out: they have no route yet.
 */
export function loadContractOperations(): ContractOperation[] {
  const file = createRequire(import.meta.url).resolve('@club/contracts/openapi.json');
  return operationsOf(JSON.parse(readFileSync(file, 'utf8')) as OpenApiLike, PLANNED_OPERATIONS);
}
