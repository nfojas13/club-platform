import type { Transaction } from '../../db/index.js';

/** Hashes a password for storage. P1-14 provides the real one; see `password-hasher.ts`. */
export const PASSWORD_HASHER = Symbol('PASSWORD_HASHER');
export interface PasswordHasher {
  /** Receives the NFKC-normalized password and returns an Argon2id PHC string. */
  hash(normalizedPassword: string): Promise<string>;
}

/** `(normalizedLowerCase) => boolean`: the common-password list of ADR 0017. */
export const COMMON_PASSWORD_CHECK = Symbol('COMMON_PASSWORD_CHECK');
export type CommonPasswordCheck = (normalizedLowerCase: string) => boolean;

export const OPERATORS_OPTIONS = Symbol('OPERATORS_OPTIONS');
export interface OperatorsOptions {
  /** How long a temporary password stays usable (ADR 0017: 72 hours by default). */
  readonly temporaryPasswordHours: number;
}
export const DEFAULT_TEMPORARY_PASSWORD_HOURS = 72;

/**
 * What the controllers need from P1-12 (`withIdempotency`). The adapter that binds it is written
 * when P1-12 merges (its shape was still changing). It must: take the request digest as an
 * HMAC-SHA-256 with a server key (the request holds a temporary password), scope the key to caller,
 * method and concrete path, and store the response in the same transaction as the operation.
 */
export const IDEMPOTENCY_PORT = Symbol('IDEMPOTENCY_PORT');
export interface IdempotentCall {
  /** From the verified principal, never from the request. */
  readonly actorId: string;
  readonly method: string;
  /** The concrete path with ids, without the query string. */
  readonly path: string;
  /** The request body. The adapter keys a digest of it; the body itself is never stored. */
  readonly request: unknown;
}
export interface IdempotentOutcome {
  readonly status: number;
  readonly body: { readonly operatorId: string };
  readonly replayed: boolean;
}
export interface IdempotencyPort {
  /** Throws 400 `idempotency_key_missing` or `bad_request` for a missing or malformed header. */
  parseKey(header: unknown): string;
  run(
    call: IdempotentCall & { readonly key: string },
    operation: (
      tx: Transaction,
    ) => Promise<{ readonly status: number; readonly body: { readonly operatorId: string } }>,
  ): Promise<IdempotentOutcome>;
}

/**
 * What the service needs from P1-11 (`AuditService`): the same shapes, so that the adapter is
 * `{ register: (...d) => audit.registry.register(...d), record: (tx, e) => audit.record(tx, e) }`.
 */
export const OPERATORS_AUDIT = Symbol('OPERATORS_AUDIT');
export type AuditFieldSpec =
  | { readonly type: 'string'; readonly maxLength: number }
  | { readonly type: 'enum'; readonly values: readonly string[] }
  | { readonly type: 'uuid' }
  | { readonly type: 'timestamp' }
  | { readonly type: 'number' }
  | { readonly type: 'boolean' };
export interface AuditActionDefinition {
  readonly action: string;
  readonly entityType: string;
  readonly fields: Readonly<Record<string, AuditFieldSpec>>;
}
export interface AuditEntry {
  readonly action: string;
  readonly entity: { readonly type: string; readonly id: string };
  readonly actor: { readonly type: 'operator'; readonly id: string };
  readonly branchId?: string | null;
  readonly app: 'manager_web' | 'manager_mobile';
  readonly reason?: string | null;
  readonly changes?: Readonly<Record<string, { readonly old?: unknown; readonly new?: unknown }>>;
}
export interface OperatorsAudit {
  register(...definitions: readonly AuditActionDefinition[]): void;
  record(tx: Transaction, entry: AuditEntry): Promise<unknown>;
}
