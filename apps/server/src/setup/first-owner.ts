import {
  SUPPORTED_CURRENCIES,
  assignmentKey,
  isIanaTimeZone,
  isSupportedCurrency,
} from '@club/domain';
import { lockManagement, type Database, type Transaction } from '../db/index.js';
import { operatorAdminRepository as operators } from '../db/operator-admin-repository.js';
import { organizationRepository } from '../db/organization-repository.js';
import { commandActor } from '../modules/audit/index.js';
import {
  checkTemporaryPassword,
  displayName,
  isStorableName,
  username,
} from '../modules/operators/index.js';
import { updateOrganizationBody } from '../modules/organization/index.js';
import { SetupRefusedError, type SetupContext } from './context.js';

export interface FirstOwnerInput {
  readonly organizationName: string;
  readonly currency: string;
  readonly timeZone: string;
  readonly defaultLocale: string;
  readonly username: string;
  readonly displayName: string;
  readonly password: string;
}

const CURRENCIES = Object.keys(SUPPORTED_CURRENCIES).join(', ');
const NAME_RULE =
  '1 to 100 characters, no spaces at the ends, no double spaces, no invisible or control characters';
const { timeZone, defaultLocale } = updateOrganizationBody.shape;

/**
 * One check per field, with the rules of the API (and the stricter name rules of the database, so
 * that no value can end as a database error). Each returns what is wrong, or undefined. No message
 * repeats the value.
 */
export const fieldProblem = {
  organizationName: (value: string): string | undefined =>
    isStorableName(value) ? undefined : `Use ${NAME_RULE}.`,
  currency: (value: string): string | undefined =>
    isSupportedCurrency(value) ? undefined : `Supported currencies: ${CURRENCIES}.`,
  timeZone: (value: string): string | undefined =>
    timeZone.safeParse(value).success && isIanaTimeZone(value)
      ? undefined
      : 'Use an IANA time zone name such as Asia/Manila.',
  defaultLocale: (value: string): string | undefined =>
    defaultLocale.safeParse(value).success ? undefined : 'Use a locale such as en or fil.',
  username: (value: string): string | undefined =>
    username.safeParse(value).success
      ? undefined
      : 'Use 3 to 64 letters, digits, dots, underscores or hyphens.',
  displayName: (value: string): string | undefined =>
    displayName.safeParse(value).success && isStorableName(value) ? undefined : `Use ${NAME_RULE}.`,
};

/** The password policy of ADR 0017, the same as for every other new password. */
export function passwordProblem(
  password: string,
  names: { readonly username: string; readonly displayName: string },
): string | undefined {
  switch (checkTemporaryPassword(password, names)) {
    case undefined:
      return undefined;
    case 'too_small':
      return 'Use at least 10 characters.';
    case 'too_big':
      return 'Use at most 128 characters.';
    default:
      return 'That password is too easy to guess.';
  }
}

export const OWNER_EXISTS =
  'An owner already exists. This command only creates the first one; nothing was changed.';
const ORGANIZATION_EXISTS =
  'An organization already exists but it has no owner. This command does not change it.';

async function assertFirstRun(tx: Transaction): Promise<void> {
  if (await operators.ownerExists(tx)) throw new SetupRefusedError(OWNER_EXISTS);
  if ((await organizationRepository.find(tx)) !== undefined) {
    throw new SetupRefusedError(ORGANIZATION_EXISTS);
  }
}

/** Early answer before anyone types anything. `createFirstOwner` checks again under the lock. */
export async function refuseIfAlreadySetUp(database: Database): Promise<void> {
  await database.withTransaction({ isolation: 'read committed', readOnly: true }, assertFirstRun);
}

/** Known to PostgreSQL under exactly this spelling (the API requires the same). */
export function isDatabaseTimeZone(database: Database, name: string): Promise<boolean> {
  return database.withTransaction({ isolation: 'read committed', readOnly: true }, (tx) =>
    organizationRepository.isDatabaseTimeZone(tx, name),
  );
}

/**
 * Creates the organization and its first owner, with the audit entries, in ONE transaction under
 * the management lock: two runs at once cannot both succeed, and a failure leaves nothing.
 */
export async function createFirstOwner(
  context: SetupContext,
  input: FirstOwnerInput,
): Promise<{ readonly organizationId: string; readonly operatorId: string }> {
  for (const [field, check] of Object.entries(fieldProblem)) {
    const problem = check(input[field as keyof typeof fieldProblem]);
    if (problem !== undefined) throw new SetupRefusedError(`${field}: ${problem}`);
  }
  const weak = passwordProblem(input.password, input);
  if (weak !== undefined) throw new SetupRefusedError(`password: ${weak}`);

  // Hashed before the transaction, so that the lock is not held while Argon2id runs.
  const passwordHash = await context.hasher.hash(input.password);
  const reason = 'first-run-setup';
  const actor = commandActor(reason);

  return context.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
    await lockManagement(tx);
    await assertFirstRun(tx);
    if (!(await organizationRepository.isDatabaseTimeZone(tx, input.timeZone))) {
      throw new SetupRefusedError('timeZone: the database does not know that spelling.');
    }

    const organization = {
      name: input.organizationName,
      currency: input.currency,
      timeZone: input.timeZone,
      defaultLocale: input.defaultLocale,
    };
    const organizationId = await organizationRepository.insert(tx, organization);
    await context.audit.record(tx, actor, {
      action: 'organization.created',
      reason,
      entity: { type: 'organization', id: organizationId },
      changes: Object.fromEntries(
        Object.entries(organization).map(([field, value]) => [field, { new: value }]),
      ),
    });

    const operatorId = await operators.insertFirstOwner(tx, {
      username: input.username,
      displayName: input.displayName,
      passwordHash,
    });
    await context.audit.record(tx, actor, {
      action: 'operator.created',
      reason,
      entity: { type: 'operator', id: operatorId },
      changes: {
        username: { new: input.username },
        displayName: { new: input.displayName },
        status: { new: 'active' },
      },
    });

    const ownerSetId = await operators.ownerSetId(tx);
    await operators.insertAssignments(tx, operatorId, [
      { permissionSetId: ownerSetId, branchId: null },
    ]);
    await context.audit.record(tx, actor, {
      action: 'operator.assignments_replaced',
      reason,
      entity: { type: 'operator', id: operatorId },
      changes: {
        addedCount: { new: 1 },
        removedCount: { new: 0 },
        added: { new: assignmentKey(ownerSetId, null) },
      },
    });
    return { organizationId, operatorId };
  });
}
