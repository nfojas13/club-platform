import type { operators as english } from '../en/operators.js';

export const operators: typeof english = {
  title: 'Mga operator',
  add: 'Magdagdag ng operator',
  displayName: 'Ipinapakitang pangalan',
  username: 'Username',
  temporaryPassword: 'Pansamantalang password',
  temporaryPasswordHint: 'Kailangan itong palitan ng operator sa unang pag-sign in.',
  active: 'Aktibo',
  disabled: 'Naka-disable',
  disable: 'I-disable',
  enable: 'I-enable',
  disableConfirm: 'I-disable si {{name}}? Masa-sign out siya at hindi makakapag-sign in.',
  enableConfirm:
    'I-enable si {{name}}? Hindi siya makakapag-sign in hangga’t hindi nare-reset ang kanyang password.',
  resetPassword: 'I-reset ang password',
  assignments: 'Access',
  addAssignment: 'Magdagdag ng access',
  removeAssignment: 'Alisin ang access',
  permissionSet: 'Set ng pahintulot',
  branch: 'Branch',
  allBranches: 'Lahat ng branch',
  noAccess: 'Wala pang access',
  signOutDevices: 'I-sign out ang lahat ng device',
  signOutDevicesConfirm: 'I-sign out ang lahat ng device ni {{name}}?',
};
