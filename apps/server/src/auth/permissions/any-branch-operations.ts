/**
 * The member operations where the permission held in ANY branch is enough for a member of ANY home
 * branch (ADR 0027): members belong to the club, not to a branch. The contract says this in the
 * description of each of them and keeps them `branch-filtered`. No other operation may be added here
 * without a decision of the human. Creating a member is not one of them: it needs the permission in
 * the home branch given.
 */
export const ANY_BRANCH_OPERATIONS: ReadonlySet<string> = new Set([
  'listCustomers',
  'getCustomer',
  'updateCustomer',
  'resetCustomerPassword',
  'disableCustomer',
  'enableCustomer',
]);
