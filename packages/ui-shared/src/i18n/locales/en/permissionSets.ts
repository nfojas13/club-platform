export const permissionSets = {
  title: 'Permission sets',
  add: 'Add permission set',
  name: 'Name',
  permissions: 'Permissions',
  duplicate: 'Duplicate',
  copyName: 'Copy of {{name}}',
  builtIn: 'Built in',
  readOnly: 'This set is built in and cannot be changed.',
  ownerAll: 'It always has every permission, except those only an Owner can give.',
  ownerOnlyKey: 'Only an Owner can give or take away this permission.',
  ownerOnlySet: 'Only an Owner can change or delete this set.',
  viewOnly: 'You can see this set but not change it.',
  usedBy: 'Used by',
  usedByCount: 'Operators using it: {{count}}',
  unused: 'Not used by anyone',
  permissionCount: 'Permissions: {{count}}',
  noPermissions: 'No permissions',
  disabledOperator: 'Disabled',
  allBranches: 'All branches',
  unknownBranch: 'Unknown branch',
  unknownPermission: 'A newer permission with no description yet',
  gone: 'This permission set no longer exists.',
  notHeld: 'You do not have this permission for all branches, so you cannot add it.',
  singleBranch: 'This set is given for a single branch, so it cannot include this.',
  holdsUnheld:
    'This set has permissions that you do not have for all branches. It cannot be saved while they stay in it.',
  leftOut: 'Not copied, because you cannot give them for all branches:',
  copyGone: 'The set to copy no longer exists.',
  save: 'Save changes',
  saveConfirm: 'Save the changes to {{name}}? They apply at once.',
  affected: 'Operators affected: {{count}}',
  includesYou: 'This includes you.',
  renameTo: 'New name: {{name}}',
  adding: 'To be added:',
  removing: 'To be removed:',
  yourChanges: 'Your unsaved changes',
  currentName: 'Name saved on the server now: {{name}}',
  discard: 'Discard my changes',
  saved: 'Permission set saved.',
  created: 'Permission set added.',
  deleted: 'Permission set deleted.',
  deleteConfirm: 'Delete this permission set? This cannot be undone.',
  inUse: 'It cannot be deleted while operators use it. Remove it from them first.',
  usageUnknown: 'Who uses this set could not be loaded.',
  allBranchesNeeded:
    'A permission in the list cannot be added while this set is given for a single branch.',
  manageNeedsView:
    'Permission to add or change does not include seeing. For operators, permission sets, the organization and branches, also give the matching "See" permission.',
  permissionRefused:
    'The server did not accept one of the permissions. Check the list and try again.',
  confirmNeedsUsage: 'Confirm is off until the number of affected operators can be loaded.',
  catalogueUnknown:
    'The list of permissions could not be loaded, so saving now could remove some. Load it again first.',
  endsMobile:
    'Operators who no longer have mobile app access from any set are signed out of the mobile app.',
  area: {
    organization: 'Organization',
    branches: 'Branches',
    settings: 'Settings',
    audit: 'Audit log',
    mobile: 'Mobile app',
    operators: 'Operators',
    permission_sets: 'Permission sets',
    hosts: 'Gaming PCs and consoles',
    devices: 'Devices',
    sessions: 'Play sessions',
    customers: 'Customers',
    pricing: 'Pricing',
    catalog: 'Product catalog',
    inventory: 'Inventory',
    sales: 'Sales',
    invoices: 'Invoices',
    orders: 'Orders',
    payments: 'Payments',
    deposits: 'Deposits',
    payment_providers: 'Payment providers',
    reconciliation: 'Reconciliation',
    shifts: 'Shifts',
    marketing: 'Marketing',
    loyalty: 'Loyalty points',
    reservations: 'Reservations',
    gamification: 'Gamification',
    xp: 'Experience points (XP)',
    rewards: 'Rewards',
    tournaments: 'Tournaments',
    apps: 'Games and apps',
    licenses: 'Licenses',
    reports: 'Reports',
    backups: 'Backups',
    plugins: 'Plugins',
  },
  /** By the two parts of the permission key. */
  permission: {
    organization: {
      view: 'See the organization details',
      manage: 'Change the organization details',
    },
    branches: {
      view: 'See branches',
      manage: 'Add, change and archive branches',
    },
    settings: {
      manage: 'Change system settings',
    },
    audit: {
      view: 'See the record of who changed what',
    },
    mobile: {
      use: 'Sign in to the Manager mobile app',
    },
    operators: {
      view: 'See operators and permission sets',
      manage:
        'Add, change, disable and enable operators, reset passwords, give access, and see and end their sessions',
      idle_signout_exempt:
        'Stay signed in on the Manager web app when nobody uses it (only an Owner can give this)',
    },
    permission_sets: {
      manage: 'Add, change and delete permission sets',
    },
    hosts: {
      view: 'See the live map, PCs and remaining time',
      manage: 'Add, change and remove PCs, PC groups and floor layouts',
      control: 'Lock, restart, shut down and wake PCs, and send messages to them',
      screenshot: "Take a picture of a PC's screen",
      remote_access: 'Access PCs remotely: run scripts and manage files and processes',
    },
    devices: {
      manage: 'Approve and revoke devices',
    },
    sessions: {
      manage: "Start, move and end play sessions, and close a customer's balance",
    },
    customers: {
      view: 'See customers, their balance, deposits, invoices and time',
      manage: 'Add and change customers, ban and unban them, and reset their passwords',
      merge: 'Merge duplicate customer accounts',
      privacy: "Export and erase customers' personal data",
    },
    pricing: {
      view: 'See prices, time packages and customer groups',
      manage: 'Change prices, time packages and customer groups',
    },
    catalog: {
      view: 'See products, categories and bundles',
      manage: 'Add and change products, categories and bundles',
    },
    inventory: {
      view: 'See stock, warehouses and suppliers',
      manage: 'Record stock movements and manage warehouses and suppliers',
    },
    sales: {
      create: 'Make sales',
      discount: 'Give discounts',
      on_account: 'Sell on account, to be paid later',
    },
    invoices: {
      void: 'Cancel (void) invoices',
    },
    orders: {
      manage: 'Handle food and item orders',
    },
    payments: {
      view: 'See payments',
      take: 'Take payments',
      refund: 'Refund payments',
      manual_ewallet: 'Record an e-wallet payment by hand, marked "unverified"',
      resolve_exceptions: 'Resolve problem payments',
    },
    deposits: {
      topup: 'Add money to a customer deposit',
      withdraw: 'Pay out money from a customer deposit',
    },
    payment_providers: {
      manage: 'Set up GCash, Maya and other payment providers',
    },
    reconciliation: {
      view: 'Compare payments with provider records and see settlements',
    },
    shifts: {
      operate: 'Open and close their own shift, record cash in and out, and see the shift report',
      view_expected_cash: 'See how much cash a shift should have on its report',
      manage: "Force-close other people's shifts",
    },
    marketing: {
      manage: 'Manage discounts, promotions, promo codes, referrals and loyalty rules',
    },
    loyalty: {
      adjust: "Change a customer's loyalty points by hand",
    },
    reservations: {
      manage: 'Manage reservations and the waiting queue',
    },
    gamification: {
      view: 'See levels, challenges, badges, seasons and leaderboards',
      manage: 'Set up levels, XP rules, challenges, badges and seasons',
    },
    xp: {
      adjust: "Change a customer's XP or season points by hand",
    },
    rewards: {
      approve: 'Approve rewards',
    },
    tournaments: {
      view: 'See tournaments',
      manage: 'Create and set up tournaments, entries and teams',
      operate: 'Run matches: check-in, start, scores and forfeits',
      resolve_disputes: 'Settle match disputes',
      override: 'Override and undo match results',
    },
    apps: {
      manage:
        'Manage games and apps, tasks, variables, deployment, security (lockdown) profiles and skins',
    },
    licenses: {
      manage: 'Manage game licenses and accounts',
    },
    reports: {
      view: 'See reports',
      financial: 'See money reports',
      export: 'Download reports and schedule them',
    },
    backups: {
      manage: 'Make and restore backups',
    },
    plugins: {
      manage: 'Add and remove plugins',
    },
  },
};
