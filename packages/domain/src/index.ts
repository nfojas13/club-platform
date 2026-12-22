export { DomainError, type DomainErrorCode } from './errors.js';
export { Money } from './money.js';
export { divideHalfUp, type ExactInteger } from './rounding.js';
export {
  DEFAULT_OUTBOX_RETRY,
  outboxHasAttemptsLeft,
  outboxRetryDelayMs,
  type OutboxRetryPolicy,
} from './outbox-retry.js';
export { isIanaTimeZone, toLocalTime, type IsoWeekday, type LocalTime } from './time.js';

// Still imported by the apps/server placeholder; remove both together.
export const PACKAGE_NAME = '@club/domain';
