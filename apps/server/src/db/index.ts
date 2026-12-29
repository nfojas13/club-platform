export {
  Database,
  type Transaction,
  type TransactionOptions,
  type IsolationLevel,
  poisonTransaction,
  isLiveTransaction,
} from './database.js';
export { DatabaseModule, type DatabaseModuleOptions } from './database.module.js';
export {
  DatabaseQueryError,
  TransactionAbortedError,
  DatabaseStartupError,
  TransactionConflictError,
  TransactionPoisonedError,
} from './errors.js';
export {
  IdempotencyService,
  IdempotencyResponseError,
  idempotencyKeyReused,
  withIdempotency,
  purgeIdempotencyKeys,
  type IdempotentResult,
  type IdempotentOutcome,
  type IdempotencyOptions,
  type JsonValue,
  type StoredMatch,
} from './idempotency.js';
export {
  IdempotencyCodes,
  IdempotencyHasher,
  IdempotencyScope,
  IDEMPOTENCY_KEY_HEADER,
  parseIdempotencyKey,
  idempotencyScope,
  computeRequestHash,
  canonicalJson,
  refuseToStore,
  keyNamesSecret,
  type IdempotencyActor,
  type UserTextField,
} from './idempotency-request.js';
export {
  permissionRepository,
  targetOperatorRepository,
  permissionSetRepository,
  type PermissionSetRecord,
  type TargetOperatorRecord,
  type AssignmentRecord,
  type OperatorAccessRecord,
} from './permission-repository.js';
export { assertDatabaseReady } from './assert-ready.js';
export {
  lockBranchPcs,
  lockManagement,
  shareBranchPcs,
  MANAGEMENT_LOCK_NAME,
} from './management-lock.js';
export { ConnectionShareBusyError } from './connection-share.js';
