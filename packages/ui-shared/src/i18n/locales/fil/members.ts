import type { members as english } from '../en/members.js';

export const members: typeof english = {
  title: 'Mga miyembro',
  add: 'Magdagdag ng miyembro',
  displayName: 'Ipinapakitang pangalan',
  username: 'Username',
  temporaryPassword: 'Pansamantalang password',
  temporaryPasswordHint:
    '8 o higit pang character. Kailangan itong palitan ng miyembro sa unang pag-sign in. Hindi ito nag-e-expire.',
  homeBranch: 'Pangunahing branch',
  chooseBranch: 'Pumili ng branch',
  otherBranch: 'Ibang branch',
  consent: 'Pumayag ang miyembro na itago ng club ang kanyang data',
  consentRecorded: 'Naitala ang pagpayag',
  joined: 'Idinagdag',
  all: 'Lahat ng katayuan',
  searchHint: 'Simula ng username o ipinapakitang pangalan',
  active: 'Aktibo',
  disabled: 'Naka-disable',
  details: 'Mga detalye',
  mustChangePassword: 'Kailangang palitan ang password sa susunod na pag-sign in.',
  saveName: 'I-save ang pangalan',
  currentName: 'Pangalang naka-save ngayon sa server: {{name}}',
  currentStatus: 'Katayuan ngayon: {{status}}',
  created: 'Naidagdag ang miyembro. Ibigay sa kanya nang personal ang pansamantalang password.',
  renamed: 'Na-save ang pangalan.',
  disable: 'I-disable',
  enable: 'I-enable',
  disableConfirm:
    'I-disable si {{name}}? Masa-sign out siya sa anumang PC at hindi makakapag-sign in.',
  enableConfirm: 'I-enable si {{name}}? Makakapag-sign in siyang muli gamit ang kanyang password.',
  disabledDone: 'Na-disable ang miyembro.',
  enabledDone: 'Na-enable ang miyembro.',
  resetPassword: 'I-reset ang password',
  resetPasswordConfirm:
    'Magtakda ng pansamantalang password para kay {{name}}? Masa-sign out siya sa PC na ginagamit niya ngayon.',
  passwordReset:
    'Na-reset ang password at na-sign out ang miyembro. Ibigay sa kanya nang personal ang pansamantalang password.',
  passwordResetDisabled:
    'Na-reset ang password. Naka-disable pa rin ang miyembro. Ibigay sa kanya nang personal ang pansamantalang password.',
};
