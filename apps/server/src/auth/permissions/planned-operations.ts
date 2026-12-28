/**
 * Operations that the contract has and the server does not build yet: contracts come first
 * (CLAUDE.md section 2). The start-up check and the tests that call every operation leave them out.
 *
 * The task that builds a route removes its line here. Until then the server refuses to start with
 * that route, so it cannot be served without the access checks and tests that come back with it.
 * Only ever take lines away.
 */
export const PLANNED_OPERATIONS: ReadonlySet<string> = new Set([
  // P2-06
  'getServerProof',
  'helloDevice',
  'listSetupCodes',
  'createSetupCode',
  'revokeSetupCode',
  // P2-07
  'listHostGroups',
  'createHostGroup',
  'updateHostGroup',
  'deleteHostGroup',
  'listStations',
  'updateStation',
  'retireStation',
  'listLayouts',
  'createLayout',
  'updateLayout',
  'deleteLayout',
  // P2-08
  'getPcSettings',
  'updatePcSettings',
  'setStaffCode',
  'clientStaffUnlock',
  // P2-09
  'listCustomers',
  'createCustomer',
  'getCustomer',
  'updateCustomer',
  'resetCustomerPassword',
  'disableCustomer',
  'enableCustomer',
  // P2-11
  'clientLogin',
  'clientChangePassword',
  'clientGuestLogin',
  'getClientSession',
  'clientLogout',
  // P2-13
  'startSession',
  'endSession',
  'sendStationCommand',
  'setStationServiceState',
  // P2-14
  'getLiveMap',
  // P2-35
  'createDeviceToken',
  'getDeviceSelf',
  'listDevices',
  'blockDevice',
  'allowDevice',
  'removeDevice',
  'replaceDevice',
]);
