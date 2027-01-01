export { DomainError, type DomainErrorCode } from './errors.js';
export { Money } from './money.js';
export {
  OWNER_ONLY_KEYS,
  OWNER_SYSTEM_KEY,
  holdsOwnerOnlyKey,
  isOwnerOnly,
  branchesWithPermission,
  buildGrants,
  canEditPermissionSet,
  canManageOperator,
  canGrantSet,
  covers,
  hasPermission,
  holdsPermissionAnywhere,
  type AssignmentRow,
  type BranchScope,
  type GrantScope,
  type PermissionGrants,
  type PermissionSetUsage,
} from './permissions.js';
export { divideHalfUp, type ExactInteger } from './rounding.js';
export {
  DEFAULT_OUTBOX_RETRY,
  outboxHasAttemptsLeft,
  outboxRetryDelayMs,
  type OutboxRetryPolicy,
} from './outbox-retry.js';
export { isListableTimeZone, listedTimeZones } from './time-zones.js';
export { isIanaTimeZone, toLocalTime, type IsoWeekday, type LocalTime } from './time.js';

export {
  ORGANIZATION_LEVEL_AREAS,
  assignmentKey,
  diffAssignments,
  isOrganizationLevel,
  operatorCallerAccess,
  permissionSetCallerAccess,
  type OperatorCallerAccess,
  type PermissionSetCallerAccess,
} from './operator-access.js';

export {
  mayResume,
  observeAvailability,
  silentLongEnough,
  type ServerAvailability,
} from './lost-connection.js';

// Still imported by the apps/server placeholder; remove both together.
export const PACKAGE_NAME = '@club/domain';
export {
  SUPPORTED_CURRENCIES,
  isIsoCurrencyCode,
  isSupportedCurrency,
  type CurrencyCode,
} from './currency.js';
export {
  MAX_STATION_NUMBER,
  MIN_STATION_NUMBER,
  chooseStationNumber,
  compareClientVersions,
  isUsableMacAddress,
  newStationName,
  numberFromComputerName,
} from './pc-adding.js';
export { mapStatus, type MapStatus, type SeatFacts } from './map-status.js';
