import type { auth as english } from '../en/auth.js';

export const auth: typeof english = {
  signIn: 'Mag-sign in',
  signingIn: 'Nagsa-sign in…',
  signOut: 'Mag-sign out',
  username: 'Username',
  password: 'Password',
  showPassword: 'Ipakita ang password',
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
};
