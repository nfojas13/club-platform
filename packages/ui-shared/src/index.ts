// Code shared by Manager web and Manager Mobile. No DOM or React Native imports.

// Web and mobile get contract types from here (or from api-client), never from @club/contracts.
export type * from '@club/contracts';
export { PERMISSION_KEYS } from '@club/contracts';

export { can, type PermissionScope } from './permissions.js';
export { CURRENCIES, formatMoney, type FormatMoneyOptions } from './money.js';
export {
  DEFAULT_TIME_ZONE,
  formatDate,
  formatDateTime,
  formatTime,
  type DateFormatOptions,
} from './datetime.js';
export {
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

// Still imported by the apps/manager-web placeholder; remove both together.
export const PACKAGE_NAME = '@club/ui-shared';
