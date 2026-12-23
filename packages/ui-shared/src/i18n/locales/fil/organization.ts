import type { organization as english } from '../en/organization.js';

export const organization: typeof english = {
  title: 'Organisasyon',
  currency: 'Currency',
  currencyFixed: 'Hindi mapapalitan ang currency.',
  timeZone: 'Time zone',
  defaultLanguage: 'Default na wika',
  branches: 'Mga branch',
  addBranch: 'Magdagdag ng branch',
  branchCode: 'Code ng branch',
  branchCodeHint:
    '2 hanggang 16 na malalaking titik, numero, gitling o underscore, na nagsisimula sa titik o numero.',
  active: 'Aktibo',
  archived: 'Naka-archive',
  archive: 'I-archive',
  archiveConfirm:
    'I-archive ang {{name}}? Hindi na gagana ang access na ibinigay para sa branch na ito. Hindi na ito mababawi.',
};
