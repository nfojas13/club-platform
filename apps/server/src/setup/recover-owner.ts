import { hostname, userInfo } from 'node:os';
import type { Secret } from '../common/secret.js';
import { authRepository } from '../db/auth-repository.js';
import { lockManagement, type Transaction } from '../db/index.js';
import { operatorAdminRepository as operators } from '../db/operator-admin-repository.js';
import { organizationRepository } from '../db/organization-repository.js';
import { commandActor, containsSecret } from '../modules/audit/index.js';
import {
  SessionAuditWriter,
  clearLoginThrottleIn,
  normalizeUsername,
} from '../modules/auth/index.js';
import { DEFAULT_TEMPORARY_PASSWORD_HOURS } from '../modules/operators/index.js';
import { endIdleSessionsIn } from '../modules/sessions/index.js';
import { askNewPassword } from './ask-new-password.js';
import { SetupRefusedError, type SetupContext } from './context.js';
import { passwordProblem } from './first-owner.js';
import type { Prompter } from './prompter.js';

/**
 * Recovery of an owner account (lost password, locked or disabled) by a person at the server. It
 * creates nobody and grants nothing: it only works on an operator who already holds the Owner set.
 */

/** Recorded in every audit entry of a recovery. */
export const RECOVERY_REASON = 'owner-recovery: command run on the server';

/** Letters, digits and a few marks only, and short, so that the reason is always accepted. */
const plain = (value: string): string => value.replace(/[^\p{L}\p{N}._ -]/gu, '?').slice(0, 100);

const osUserName = (): string => {
  try {
    return userInfo().username;
  } catch {
    return 'unknown';
  }
};

/**
 * The reason with who ran the command, as the machine reports it. A hint for whoever reads the
 * audit log, not proof. Left out when the audit log would refuse it, so that it never blocks a
 * recovery. At most about 300 characters.
 */
export function recoveryReason(user = osUserName(), host = hostname()): string {
  const full = `${RECOVERY_REASON} (OS user ${plain(user)}, host ${plain(host)}; a hint only)`;
  return containsSecret(full) ? RECOVERY_REASON : full;
}

const NO_OWNER = 'No owner exists. Use pnpm db:create-owner; nothing was changed.';
const NOT_AN_OWNER = 'There is no owner with that user name; nothing was changed.';
const WRONG_ORGANIZATION = 'That is not the organization name; nothing was changed.';

export interface RecoverOwnerInput {
  readonly username: string;
  /** As typed; it must be the name of the organization, exactly. */
  readonly organizationName: string;
  readonly temporaryPassword: string;
}

async function organizationOfOwners(tx: Transaction) {
  const organization = (await operators.ownerExists(tx))
    ? await organizationRepository.find(tx)
    : undefined;
  if (organization === undefined) throw new SetupRefusedError(NO_OWNER);
  return organization;
}

/** The operator of that name, only when they hold the Owner set. Disabled owners included. */
async function findOwner(tx: Transaction, username: string) {
  const operator = await authRepository.findOperatorByUsername(tx, normalizeUsername(username));
  if (operator === undefined || !(await authRepository.holdsOwnerSet(tx, operator.id))) {
    throw new SetupRefusedError(NOT_AN_OWNER);
  }
  return operator;
}

/** Spaces included; NFC only, so two ways of typing one accented letter count as the same. */
function assertOrganizationName(typed: string, name: string): void {
  if (typed.normalize('NFC') !== name.normalize('NFC')) {
    throw new SetupRefusedError(WRONG_ORGANIZATION);
  }
}

const read = <T>(context: SetupContext, work: (tx: Transaction) => Promise<T>): Promise<T> =>
  context.database.withTransaction({ isolation: 'read committed', readOnly: true }, work);

/**
 * One transaction under the management lock: enables the account if it is disabled, sets the
 * temporary password (forced change, the normal deadline; the database ends every session and
 * raises `auth_version`), lifts the sign-in lock and writes the audit entries. Everything is
 * checked again under the lock.
 */
export async function recoverOwner(
  context: SetupContext,
  identifierKey: Secret,
  input: RecoverOwnerInput,
): Promise<{ readonly operatorId: string; readonly enabled: boolean }> {
  const before = await read(context, async (tx) => {
    assertOrganizationName(input.organizationName, (await organizationOfOwners(tx)).name);
    return findOwner(tx, input.username);
  });
  const weak = passwordProblem(input.temporaryPassword, before);
  if (weak !== undefined) throw new SetupRefusedError(`password: ${weak}`);

  // Hashed before the transaction, so that the lock is not held while Argon2id runs.
  const passwordHash = await context.hasher.hash(input.temporaryPassword);
  const actor = commandActor('owner-recovery');
  const reason = recoveryReason();
  const sessionAudit = new SessionAuditWriter(context.audit);

  return context.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
    await lockManagement(tx);
    assertOrganizationName(input.organizationName, (await organizationOfOwners(tx)).name);
    const found = await findOwner(tx, input.username);
    // Waits for a sign-in or a password change of this operator that is under way.
    await authRepository.lockOperatorForUpdate(tx, found.id);
    const owner = await findOwner(tx, input.username);
    const operatorId = owner.id;
    const enabled = owner.status === 'disabled';
    // Idle-expired sessions end as such first (ADR 0021), so that the count is of live ones.
    await endIdleSessionsIn(tx, sessionAudit, { operatorId });
    const liveSessions = await operators.countActiveSessions(tx, operatorId);
    const record = (
      action: string,
      changes: Readonly<Record<string, { readonly old?: unknown; readonly new?: unknown }>>,
    ) =>
      context.audit.record(tx, actor, {
        action,
        reason,
        entity: { type: 'operator', id: operatorId },
        changes,
      });

    if (enabled) {
      await operators.enable(tx, operatorId);
      await record('operator.enabled', { status: { old: 'disabled', new: 'active' } });
    }
    await operators.setTemporaryPassword(
      tx,
      operatorId,
      passwordHash,
      DEFAULT_TEMPORARY_PASSWORD_HOURS,
    );
    const after = await operators.find(tx, operatorId);
    await record('operator.password_reset', {
      credentialChanged: { new: true },
      ...(after?.mustChangeBy ? { mustChangeBy: { new: after.mustChangeBy } } : {}),
      sessionsRevokedCount: { new: liveSessions },
    });
    await clearLoginThrottleIn(tx, identifierKey, owner.username);
    await record('operator.login_unlocked', {});
    return { operatorId, enabled };
  });
}

/** Asks the questions of `pnpm db:recover-owner` and recovers the account. */
export async function askAndRecoverOwner(
  context: SetupContext,
  identifierKey: Secret,
  prompter: Prompter,
  say: (line: string) => void,
): Promise<void> {
  // Early answer before anyone types anything.
  const organization = await read(context, organizationOfOwners);

  say('Owner account recovery: a new temporary password for an existing owner.');
  const typedUsername = (await prompter.ask('User name of the owner: ')).trim();
  const owner = await read(context, (tx) => findOwner(tx, typedUsername));
  const organizationName = await prompter.ask('Type or paste the organization name exactly: ');
  assertOrganizationName(organizationName, organization.name);
  const temporaryPassword = await askNewPassword(prompter, say, 'New temporary password', owner);

  say(`\nOrganization: ${organization.name}`);
  say(`Owner:        ${owner.username} (${owner.displayName})`);
  say(`Account:      ${owner.status === 'disabled' ? 'disabled, will be enabled' : 'active'}`);
  say(
    `This sets the temporary password (to be changed at the next sign-in, within ` +
      `${DEFAULT_TEMPORARY_PASSWORD_HOURS} hours), ends every session of this account and ` +
      'lifts its sign-in lock.',
  );
  if ((await prompter.ask('Type yes to recover: ')).trim().toLowerCase() !== 'yes') {
    throw new SetupRefusedError('Not confirmed; nothing was changed.');
  }
  // Nothing more is asked. The terminal is given back first, so that Ctrl+C stops the work below
  // (and the database rolls the open transaction back).
  prompter.close();
  await recoverOwner(context, identifierKey, {
    username: owner.username,
    organizationName,
    temporaryPassword,
  });
  say('Done. Sign in with the temporary password; you will be asked to choose a new one.');
  say(
    'If sign-in is still refused, wait 15 minutes and check that the .env file used here matches ' +
      'the one of the server.',
  );
}
