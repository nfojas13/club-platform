export { DomainError, type DomainErrorCode } from './errors.js';
export { Money } from './money.js';
export { divideHalfUp, type ExactInteger } from './rounding.js';
export { isIanaTimeZone, toLocalTime, type IsoWeekday, type LocalTime } from './time.js';

export {
  ORGANIZATION_LEVEL_AREAS,
  assignmentKey,
  canGrant,
  covers,
  diffAssignments,
  effectiveGrants,
  firstUncovered,
  holdsEverywhere,
  holdsIn,
  isOrganizationLevel,
  type EffectiveGrants,
  type PermissionGrant,
  type Reach,
} from './operator-access.js';
export {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  checkPassword,
  normalizePassword,
  type PasswordContext,
  type PasswordIssue,
} from './password-policy.js';

// Still imported by the apps/server placeholder; remove both together.
export const PACKAGE_NAME = '@club/domain';
