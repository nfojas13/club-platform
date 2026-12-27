import type { organization as english } from '../en/organization.js';

export const organization: typeof english = {
  webIdleSignOut: 'Pag-sign out ng web kapag walang gumagamit (minuto)',
  webIdleSignOutHint:
    'Magsa-sign out ang Manager web app pagkalipas ng ganitong dami ng minuto na walang keyboard o pointer input. 5 hanggang 1440. Hindi apektado ang mobile app.',
  webIdleSignOutOwnerOnly: 'Owner lang ang makapagbabago nito.',
  title: 'Organisasyon',
  currency: 'Currency',
  currencyFixed: 'Itinatakda ang currency sa pag-setup ng club at hindi na mapapalitan.',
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
    'I-archive ang {{name}}? Mananatili ang access na ibinigay para sa branch na ito pero wala na itong pahihintulutan. Maaaring ma-sign out sa mobile app ang mga operator. Hindi na ito mababawi mula sa app.',
  reasonHint: 'Itinatala sa audit log.',
  branchGone: 'Hindi available ang branch na ito.',
  saveName: 'I-save ang pangalan',
  saveChanges: 'I-save ang mga pagbabago',
  saved: 'Na-save ang organisasyon.',
  branchCreated: 'Naidagdag ang branch.',
  branchRenamed: 'Na-save ang pangalan ng branch.',
  branchArchived: 'Na-archive ang branch.',
  languageHint: 'Ginagamit para sa mga operator na hindi pa pumipili ng wika.',
  timeZoneRefused: 'Hindi tinatanggap ng server ang time zone na ito. Pumili ng iba.',
  timeZoneConfirm: 'Palitan ang time zone mula {{from}} patungong {{to}}?',
  timeZoneEffect:
    'Ipapakita ang mga petsa at oras, at susundin ang mga iskedyul, sa bagong time zone.',
  savedNow: 'Ang naka-save sa server ngayon: {{value}}',
};
