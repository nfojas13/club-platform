import type { permissionSets as english } from '../en/permissionSets.js';

export const permissionSets: typeof english = {
  title: 'Mga set ng pahintulot',
  add: 'Magdagdag ng set ng pahintulot',
  name: 'Pangalan',
  permissions: 'Mga pahintulot',
  duplicate: 'Gumawa ng kopya',
  copyName: 'Kopya ng {{name}}',
  builtIn: 'Built-in',
  readOnly: 'Built-in ang set na ito at hindi mababago.',
  ownerAll:
    'Laging mayroon nito ang lahat ng pahintulot, maliban sa mga Owner lang ang makapagbibigay.',
  ownerOnlyKey: 'Owner lang ang makapagbibigay o makapag-aalis ng pahintulot na ito.',
  ownerOnlySet: 'Owner lang ang makapagbabago o makapagbubura ng set na ito.',
  viewOnly: 'Makikita mo ang set na ito pero hindi mababago.',
  usedBy: 'Mga gumagamit',
  usedByCount: 'Mga operator na gumagamit: {{count}}',
  unused: 'Walang gumagamit',
  permissionCount: 'Mga pahintulot: {{count}}',
  noPermissions: 'Walang pahintulot',
  disabledOperator: 'Naka-disable',
  allBranches: 'Lahat ng branch',
  unknownBranch: 'Hindi kilalang branch',
  unknownPermission: 'Bagong pahintulot na wala pang paglalarawan',
  gone: 'Wala na ang set ng pahintulot na ito.',
  notHeld: 'Wala ka ng pahintulot na ito para sa lahat ng branch, kaya hindi mo ito maidadagdag.',
  singleBranch: 'Ibinigay ang set na ito para sa iisang branch, kaya hindi ito maisasama.',
  holdsUnheld:
    'May pahintulot ang set na ito na wala ka para sa lahat ng branch. Hindi ito mase-save habang nandito ang mga iyon.',
  leftOut: 'Hindi kinopya dahil hindi mo maibibigay ang mga ito para sa lahat ng branch:',
  copyGone: 'Wala na ang set na kokopyahin.',
  save: 'I-save ang mga pagbabago',
  saveConfirm: 'I-save ang mga pagbabago sa {{name}}? Agad itong magkakabisa.',
  affected: 'Mga apektadong operator: {{count}}',
  includesYou: 'Kasama ka rito.',
  renameTo: 'Bagong pangalan: {{name}}',
  adding: 'Idadagdag:',
  removing: 'Aalisin:',
  yourChanges: 'Mga hindi pa na-save na pagbabago',
  currentName: 'Pangalang naka-save sa server ngayon: {{name}}',
  discard: 'Itapon ang mga pagbabago ko',
  saved: 'Na-save ang set ng pahintulot.',
  created: 'Naidagdag ang set ng pahintulot.',
  deleted: 'Nabura ang set ng pahintulot.',
  deleteConfirm: 'Burahin ang set ng pahintulot na ito? Hindi na ito mababawi.',
  inUse: 'Hindi ito mabubura habang may gumagamit. Alisin muna ito sa kanila.',
  usageUnknown: 'Hindi ma-load kung sino ang gumagamit ng set na ito.',
  allBranchesNeeded:
    'May pahintulot sa listahan na hindi maidadagdag habang ibinibigay ang set na ito para sa iisang branch.',
  manageNeedsView:
    'Hindi kasama ang pagtingin sa pahintulot na magdagdag o magbago. Para sa mga operator, set ng pahintulot, organisasyon at branch, ibigay rin ang katumbas na pahintulot na "Tingnan".',
  permissionRefused:
    'Hindi tinanggap ng server ang isa sa mga pahintulot. Suriin ang listahan at subukan ulit.',
  confirmNeedsUsage:
    "Hindi pa makakapag-confirm hangga't hindi nalo-load ang bilang ng mga apektadong operator.",
  catalogueUnknown:
    'Hindi ma-load ang listahan ng mga pahintulot, kaya maaaring may maalis kung magse-save ngayon. I-load muna ulit.',
  endsMobile:
    'Masa-sign out sa mobile app ang mga operator na wala nang access dito mula sa anumang set.',
  area: {
    organization: 'Organisasyon',
    branches: 'Mga branch',
    settings: 'Mga setting',
    audit: 'Audit log',
    mobile: 'Mobile app',
    operators: 'Mga operator',
    permission_sets: 'Mga set ng pahintulot',
    hosts: 'Mga gaming PC at console',
    devices: 'Mga device',
    sessions: 'Mga sesyon ng paglalaro',
    customers: 'Mga customer',
    pricing: 'Presyo',
    catalog: 'Katalogo ng produkto',
    inventory: 'Imbentaryo',
    sales: 'Benta',
    invoices: 'Mga invoice',
    orders: 'Mga order',
    payments: 'Mga bayad',
    deposits: 'Mga deposito',
    payment_providers: 'Mga payment provider',
    reconciliation: 'Pagtutugma ng bayad',
    shifts: 'Mga shift',
    marketing: 'Marketing',
    loyalty: 'Mga loyalty point',
    reservations: 'Mga reserbasyon',
    gamification: 'Gamification',
    xp: 'Experience points (XP)',
    rewards: 'Mga gantimpala',
    tournaments: 'Mga torneo',
    apps: 'Mga laro at app',
    licenses: 'Mga lisensya',
    reports: 'Mga ulat',
    backups: 'Mga backup',
    plugins: 'Mga plugin',
  },
  /** By the two parts of the permission key. */
  permission: {
    organization: {
      view: 'Tingnan ang detalye ng organisasyon',
      manage: 'Baguhin ang detalye ng organisasyon',
    },
    branches: {
      view: 'Tingnan ang mga branch',
      manage: 'Magdagdag, magbago at mag-archive ng branch',
    },
    settings: {
      manage: 'Baguhin ang mga setting ng system',
    },
    audit: {
      view: 'Tingnan ang talaan kung sino ang nagbago ng ano',
    },
    mobile: {
      use: 'Mag-sign in sa Manager mobile app',
    },
    operators: {
      view: 'Tingnan ang mga operator at set ng pahintulot',
      manage:
        'Magdagdag, magbago, mag-disable at mag-enable ng operator, mag-reset ng password, magbigay ng access, at tingnan at tapusin ang mga sesyon nila',
      idle_signout_exempt:
        'Manatiling naka-sign in sa Manager web app kahit walang gumagamit (Owner lang ang makapagbibigay nito)',
    },
    permission_sets: {
      manage: 'Magdagdag, magbago at magbura ng set ng pahintulot',
    },
    hosts: {
      view: 'Tingnan ang live map, mga PC at natitirang oras',
      manage: 'Magdagdag, magbago at mag-alis ng PC, grupo ng PC at ayos ng floor plan',
      control:
        'Mag-lock, mag-restart, mag-shut down at magbukas ng PC, at magpadala ng mensahe rito',
      screenshot: 'Kumuha ng larawan ng screen ng PC',
      remote_access:
        'Mag-access ng PC mula sa malayo: magpatakbo ng script at pamahalaan ang mga file at process',
    },
    devices: {
      manage: 'Aprubahan at bawiin ang mga device',
    },
    sessions: {
      manage: 'Magsimula, maglipat at magtapos ng sesyon, at isara ang balanse ng customer',
    },
    customers: {
      view: 'Tingnan ang mga customer, ang balanse, deposito, invoice at oras nila',
      manage:
        'Magdagdag at magbago ng customer, mag-ban at mag-unban, at mag-reset ng password nila',
      merge: 'Pagsamahin ang mga dobleng account ng customer',
      privacy: 'I-export at burahin ang personal na datos ng mga customer',
    },
    pricing: {
      view: 'Tingnan ang mga presyo, time package at grupo ng customer',
      manage: 'Baguhin ang mga presyo, time package at grupo ng customer',
    },
    catalog: {
      view: 'Tingnan ang mga produkto, kategorya at bundle',
      manage: 'Magdagdag at magbago ng produkto, kategorya at bundle',
    },
    inventory: {
      view: 'Tingnan ang stock, mga bodega at supplier',
      manage: 'Magtala ng galaw ng stock at pamahalaan ang mga bodega at supplier',
    },
    sales: {
      create: 'Magbenta',
      discount: 'Magbigay ng diskwento',
      on_account: 'Magbenta nang pautang, babayaran sa ibang pagkakataon',
    },
    invoices: {
      void: 'Magpawalang-bisa (void) ng invoice',
    },
    orders: {
      manage: 'Asikasuhin ang mga order ng pagkain at gamit',
    },
    payments: {
      view: 'Tingnan ang mga bayad',
      take: 'Tumanggap ng bayad',
      refund: 'Mag-refund ng bayad',
      manual_ewallet: 'Manu-manong itala ang bayad sa e-wallet, may markang "hindi beripikado"',
      resolve_exceptions: 'Ayusin ang mga bayad na may problema',
    },
    deposits: {
      topup: 'Magdagdag ng pera sa deposito ng customer',
      withdraw: 'Magbalik ng pera mula sa deposito ng customer',
    },
    payment_providers: {
      manage: 'I-set up ang GCash, Maya at iba pang payment provider',
    },
    reconciliation: {
      view: 'Ihambing ang mga bayad sa talaan ng provider at tingnan ang mga settlement',
    },
    shifts: {
      operate:
        'Magbukas at magsara ng sariling shift, magtala ng pasok at labas na cash, at tingnan ang ulat ng shift',
      view_expected_cash: 'Tingnan sa ulat kung magkano dapat ang cash ng shift',
      manage: 'Puwersahang isara ang shift ng ibang tao',
    },
    marketing: {
      manage: 'Pamahalaan ang mga diskwento, promo, promo code, referral at tuntunin ng loyalty',
    },
    loyalty: {
      adjust: 'Manu-manong baguhin ang loyalty points ng customer',
    },
    reservations: {
      manage: 'Pamahalaan ang mga reserbasyon at pila ng naghihintay',
    },
    gamification: {
      view: 'Tingnan ang mga level, challenge, badge, season at leaderboard',
      manage: 'I-set up ang mga level, tuntunin ng XP, challenge, badge at season',
    },
    xp: {
      adjust: 'Manu-manong baguhin ang XP o season points ng customer',
    },
    rewards: {
      approve: 'Aprubahan ang mga gantimpala',
    },
    tournaments: {
      view: 'Tingnan ang mga torneo',
      manage: 'Gumawa at mag-set up ng torneo, mga kalahok at team',
      operate: 'Patakbuhin ang mga laban: check-in, pagsisimula, iskor at forfeit',
      resolve_disputes: 'Lutasin ang mga pagtatalo sa laban',
      override: 'Palitan at bawiin ang resulta ng laban',
    },
    apps: {
      manage:
        'Pamahalaan ang mga laro at app, task, variable, deployment, security (lockdown) profile at skin',
    },
    licenses: {
      manage: 'Pamahalaan ang mga lisensya at account ng laro',
    },
    reports: {
      view: 'Tingnan ang mga ulat',
      financial: 'Tingnan ang mga ulat tungkol sa pera',
      export: 'Mag-download ng mga ulat at iiskedyul ang mga ito',
    },
    backups: {
      manage: 'Gumawa at mag-restore ng backup',
    },
    plugins: {
      manage: 'Magdagdag at mag-alis ng plugin',
    },
  },
};
