// Code shared by Manager web and Manager Mobile. No DOM or React Native imports.

// Web and mobile get contract types from here (or from api-client), never from @club/contracts.
export type * from '@club/contracts';
export { PERMISSION_KEYS, WEB_IDLE_SIGN_OUT } from '@club/contracts';

export { can, type PermissionScope } from './permissions.js';
export { canOpenScreen, type ScreenId } from './screens.js';
export { selectBranch, selectableBranches } from './branches.js';
export {
  changePasswordSchema,
  loginSchema,
  validateForm,
  type ChangePasswordForm,
  type FormFieldCode,
  type LoginForm,
  type Validated,
} from './auth-schemas.js';
export {
  allBranchesOnly,
  assignmentKey,
  assignmentsKey,
  createOperatorSchema,
  renameOperatorSchema,
  resetPasswordSchema,
  statusReasonSchema,
  type AssignmentChoice,
} from './operator-schemas.js';
export {
  hostGroupNameSchema,
  offlineTimeoutSchema,
  staffCodeSchema,
  stationSchema,
} from './host-schemas.js';
export {
  commandMessageSchema,
  commandOutcome,
  needsConfirmation,
  seatActions,
  type ConfirmedSeatAction,
  type SeatAction,
} from './seat-actions.js';
export { compareDevices, deviceActions, type DeviceAction } from './devices.js';
export { createMemberSchema, resetMemberPasswordSchema } from './member-schemas.js';
export {
  applyPermissionChanges,
  holdsForAllBranches,
  NO_CHANGES,
  mayPutInSet,
  permissionLock,
  permissionSetNameSchema,
  togglePermission,
  type OwnerOnlyInfo,
  type PermissionChanges,
  type PermissionLock,
} from './permission-sets.js';
export {
  archiveBranchSchema,
  branchNameSchema,
  createBranchSchema,
  localeChoices,
  organizationSchema,
  timeZoneChoices,
  webIdleSignOutSchema,
  type LocaleChoice,
} from './organization.js';
export { waitTime } from './wait.js';
export { CURRENCIES, formatMoney, type FormatMoneyOptions } from './money.js';
export {
  DEFAULT_TIME_ZONE,
  formatDate,
  formatDateTime,
  formatDuration,
  formatTime,
  type DateFormatOptions,
} from './datetime.js';
export {
  areaMessageKey,
  permissionMessageKey,
  DEFAULT_LANGUAGE,
  LANGUAGES,
  NAMESPACES,
  fieldProblemMessageKey,
  problemMessageKey,
  resolveLanguage,
  resources,
  type Language,
  type Namespace,
  type Resources,
} from './i18n/index.js';

// Left from the package scaffold: only index.test.ts uses it.
export const PACKAGE_NAME = '@club/ui-shared';
