import type { auth as english } from '../en/auth.js';

export const auth: typeof english = {
  signIn: 'Mag-sign in',
  signingIn: 'Nagsa-sign in…',
  signOut: 'Mag-sign out',
  username: 'Username',
  password: 'Password',
  showPassword: 'Ipakita ang password',
  idleSignedOut: 'Na-sign out ka dahil matagal na walang gumamit ng app. Mag-sign in ulit.',
  stillThereTitle: 'Nandiyan ka pa ba?',
  stillThereBody:
    'Matagal nang walang gumagamit ng app. Masa-sign out ka sa loob ng {{seconds}} s.',
  stillThereStay: 'Manatiling naka-sign in',
  sessionEnded: 'Natapos na ang iyong session. Mag-sign in muli.',
  lockedOut: 'Masyadong maraming maling subok. Maghintay muna bago sumubok muli.',
  changePassword: 'Palitan ang password',
  mustChangePassword: 'Kailangan mong palitan ang iyong password bago magpatuloy.',
  currentPassword: 'Kasalukuyang password',
  newPassword: 'Bagong password',
  confirmNewPassword: 'Ulitin ang bagong password',
  passwordMismatch: 'Hindi magkatugma ang mga bagong password.',
  passwordHint:
    'Gumamit ng 10 hanggang 128 character. Huwag gumamit ng karaniwang password, ng iyong username, o ng iyong pangalan.',
  passwordChanged: 'Napalitan na ang password',
  sessions: 'Mga naka-sign in na device',
  thisDevice: 'Device na ito',
  unknownDevice: 'Hindi kilalang device',
  lastUsed: 'Huling ginamit: {{time}}',
  endSession: 'I-sign out ang device na ito',
  dismiss: 'Isara ang mensahe',
  lockedOutMinutes:
    'Masyadong maraming maling subok. Subukan muli pagkalipas ng {{minutes}} min {{seconds}} s.',
  lockedOutSeconds: 'Masyadong maraming maling subok. Subukan muli pagkalipas ng {{seconds}} s.',
  signedOut: 'Naka-sign out ka na.',
  endedInAnotherTab: 'Natapos ang session sa ibang tab, kaya naka-sign out na rin ang tab na ito.',
  operatorChanged: 'May ibang nag-sign in sa ibang tab. Walang na-sign out mula rito.',
  signOutFailed:
    'Hindi natuloy ang pag-sign out: naka-sign in ka pa rin. Suriin ang koneksyon at subukan muli.',
  signOutUnconfirmed:
    'Hindi makumpirma ang pag-sign out. Isinara na ng app ang iyong session, pero maaaring aktibo pa ito sa server. Mag-sign in muli at tapusin ito sa Aking account, o humingi ng tulong sa administrator.',
  temporaryExpired: 'Nag-expire na ang pansamantalang password. Humingi ng bago sa administrator.',
  signingOut: 'Nagsa-sign out…',
  currentPasswordWrong:
    'Mali ang kasalukuyang password. Kung kapapalit mo lang nito, gamitin ang bago.',
  passwordOutcomeUnknown:
    'Walang dumating na sagot, kaya maaaring napalitan o hindi ang iyong password. Huwag ipagpalagay ang alinman. Mag-sign out, saka mag-sign in gamit ang bagong password; kung hindi gumana, gamitin ang luma.',
  passwordRefusedAfterUnknown:
    'Tinanggihan ng server ang kasalukuyang password, posibleng dahil natuloy ang naunang pagpapalit. Subukan ang bagong password bilang kasalukuyan, o mag-sign out at mag-sign in gamit ang bagong password.',
  changingPassword: 'Pinapalitan ang password…',
  otherDevicesSignedOut: 'Napalitan na ang password. Na-sign out ang iba mong mga device.',
  appWeb: 'Web browser',
  appMobile: 'Mobile app',
  created: 'Nag-sign in: {{time}}',
  expires: 'Matatapos nang hindi lalampas sa {{time}}',
  noSessions: 'Walang naka-sign in na device na ibinalik.',
  sessionEndedOk: 'Na-sign out na ang device.',
  sessionAlreadyEnded: 'Naka-sign out na ang device na iyon.',
  sessionEndFailed:
    'Hindi makumpirmang na-sign out ang device. Tingnan ang listahan at subukan muli.',
  endNamedSession: 'I-sign out ang device na ito: {{device}}, {{time}}',
  account: 'Aking account',
  previousSignOutUnconfirmed:
    'Hindi makumpirma ang naunang pag-sign out, kaya maaaring aktibo pa ang session na iyon sa server. Maaari itong tapusin ng may-ari sa Aking account, o humingi ng tulong sa administrator.',
};
