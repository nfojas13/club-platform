import { randomBytes } from 'node:crypto';
import { assignmentKey, isOrganizationLevel } from '@club/domain';
import { uuidv7 } from '../common/uuid7.js';
import { lockManagement, type Transaction } from '../db/index.js';
import { operatorAdminRepository as operators } from '../db/operator-admin-repository.js';
import { organizationRepository } from '../db/organization-repository.js';
import { seedRepository as seed } from '../db/seed-repository.js';
import { commandActor, type AuditContext } from '../modules/audit/index.js';
import { AUDIT_KEY_GROUP, DEFAULT_TEMPORARY_PASSWORD_HOURS } from '../modules/operators/index.js';
import { SetupRefusedError, type Env, type SetupContext } from './context.js';
import { PERMISSION_SET_PRESETS, type PermissionSetPreset } from './presets.js';
import type { Prompter } from './prompter.js';

const REASON = 'demo-seed';
const NO_OWNER = 'Run `pnpm db:create-owner` first; there is no owner yet.';

/** Fails closed: only the two exact values allow the seed. Unset or anything else refuses. */
export function assertSeedAllowed(env: Env): void {
  if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') {
    throw new SetupRefusedError(
      'The demo seed only runs when NODE_ENV is set to development or test. ' +
        'Add NODE_ENV=development to .env on a development machine. Never seed a real club.',
    );
  }
}

/** Host, port and database of a connection URL. Never the user or the password. */
export function databaseTarget(databaseUrl: string): string {
  const url = new URL(databaseUrl);
  // `?host=` and `?port=` override the address part, as the database driver reads it.
  const host = url.searchParams.get('host') || url.hostname || 'localhost';
  const port = url.searchParams.get('port') || url.port || '5432';
  return `${decodeURIComponent(url.pathname.slice(1))} on ${host}:${port}`;
}

/**
 * The second guard of the seed, one that no setting can satisfy: a person reads which database and
 * which club are about to get demo data, and types the club's name. Writes nothing.
 */
export async function confirmSeedTarget(
  context: SetupContext,
  databaseUrl: string,
  prompter: Prompter,
  say: (line: string) => void,
): Promise<void> {
  const organization = await context.database.withTransaction(
    { isolation: 'read committed', readOnly: true },
    async (tx) =>
      (await operators.ownerExists(tx)) ? await organizationRepository.find(tx) : undefined,
  );
  if (organization === undefined) throw new SetupRefusedError(NO_OWNER);

  say('This writes DEMO DATA, with new operator accounts. Never do this on a real club.');
  say(`Database:     ${databaseTarget(databaseUrl)}`);
  say(`Organization: ${organization.name}`);
  const typed = await prompter.ask('Type the organization name to continue: ');
  // Exact, spaces included; NFC only, so two ways of typing one accented letter count as the same.
  if (typed.normalize('NFC') !== organization.name.normalize('NFC')) {
    throw new SetupRefusedError('That is not the organization name; nothing was changed.');
  }
}

export const DEMO_BRANCHES = [
  { slug: 'main', code: 'DEMO-MAIN', name: 'Demo Main Branch' },
  { slug: 'north', code: 'DEMO-NORTH', name: 'Demo North Branch' },
] as const;

export const DEMO_OPERATORS = [
  { slug: 'manager', username: 'demo_manager', displayName: 'Demo Manager', branch: 'main' },
  { slug: 'cashier', username: 'demo_cashier', displayName: 'Demo Cashier', branch: 'main' },
  {
    slug: 'tournament_staff',
    username: 'demo_tournament',
    displayName: 'Demo Tournament Staff',
    branch: 'north',
  },
  { slug: 'viewer', username: 'demo_viewer', displayName: 'Demo Viewer', branch: 'north' },
] as const;

export interface SeedResult {
  readonly branchesCreated: string[];
  readonly setsCreated: string[];
  /** Only the operators made by this run; the password is shown once and stored nowhere. */
  readonly operatorsCreated: { readonly username: string; readonly temporaryPassword: string }[];
  /** Operators that were not made because they could not be assigned. */
  readonly operatorsSkipped: { readonly username: string; readonly why: string }[];
}

/**
 * Demo branches, permission-set presets and operators, in one transaction under the management lock.
 * An item that the seed made before (marker), or that already exists under the same code, name or
 * user name, is left exactly as it is: no rename back, no new password, no new assignment.
 *
 * An operator is assigned only to a permission set that the seed itself made: a set of a person
 * with a preset name may hold anything. When that is not possible the operator is not created, so
 * that a later run can still make it.
 */
export async function seedDemo(context: SetupContext): Promise<SeedResult> {
  const actor = commandActor(REASON);
  // Random temporary passwords, hashed before the lock is taken.
  const credentials = new Map<string, { password: string; hash: string }>();
  for (const operator of DEMO_OPERATORS) {
    const password = randomBytes(15).toString('base64url');
    credentials.set(operator.slug, { password, hash: await context.hasher.hash(password) });
  }

  return context.database.withTransaction({ isolation: 'read committed' }, async (tx) => {
    await lockManagement(tx);
    if (
      !(await operators.ownerExists(tx)) ||
      (await organizationRepository.find(tx)) === undefined
    ) {
      throw new SetupRefusedError(NO_OWNER);
    }
    const result: SeedResult = {
      branchesCreated: [],
      setsCreated: [],
      operatorsCreated: [],
      operatorsSkipped: [],
    };

    /** The id of the item: from the marker, else by its natural key, else newly created. */
    const once = async (
      key: string,
      find: () => Promise<string | undefined>,
      create: () => Promise<string>,
    ): Promise<string> => {
      const known = (await seed.marker(tx, key)) ?? (await find());
      if (known !== undefined) return known;
      const id = await create();
      await seed.addMarker(tx, key, id);
      return id;
    };

    const branchIds = new Map<string, string>();
    for (const branch of DEMO_BRANCHES) {
      const id = await once(
        `demo_seed.branch.${branch.slug}`,
        () => seed.branchIdByCode(tx, branch.code),
        async () => {
          const created = await organizationRepository.insertBranch(tx, branch.code, branch.name);
          await context.audit.record(tx, actor, {
            action: 'branch.created',
            reason: REASON,
            entity: { type: 'branch', id: created },
            branchId: created,
            changes: {
              code: { new: branch.code },
              name: { new: branch.name },
              status: { new: 'active' },
            },
          });
          result.branchesCreated.push(branch.code);
          return created;
        },
      );
      branchIds.set(branch.slug, id);
    }

    /** Only the sets that have a marker, which is to say that the seed made them. */
    const seededSets = new Map<string, string>();
    for (const preset of PERMISSION_SET_PRESETS) {
      const key = `demo_seed.set.${preset.slug}`;
      let id = await seed.marker(tx, key);
      if (id === undefined) {
        if ((await seed.setIdByName(tx, preset.name)) !== undefined) continue;
        id = await createSet(context, tx, actor, preset);
        await seed.addMarker(tx, key, id);
        result.setsCreated.push(preset.name);
      }
      seededSets.set(preset.slug, id);
    }

    for (const operator of DEMO_OPERATORS) {
      const key = `demo_seed.operator.${operator.slug}`;
      if (
        (await seed.marker(tx, key)) !== undefined ||
        (await seed.operatorIdByUsername(tx, operator.username)) !== undefined
      ) {
        continue;
      }
      const setId = seededSets.get(operator.slug);
      const branchId = branchIds.get(operator.branch) as string;
      const why =
        setId === undefined
          ? 'a permission set with the preset name exists that the seed did not make'
          : await whyNotAssignable(tx, setId, branchId);
      if (setId === undefined || why !== undefined) {
        result.operatorsSkipped.push({ username: operator.username, why: why as string });
        continue;
      }

      const credential = credentials.get(operator.slug) as { password: string; hash: string };
      const id = await operators.insert(tx, {
        username: operator.username,
        displayName: operator.displayName,
        passwordHash: credential.hash,
        temporaryPasswordHours: DEFAULT_TEMPORARY_PASSWORD_HOURS,
      });
      await context.audit.record(tx, actor, {
        action: 'operator.created',
        reason: REASON,
        entity: { type: 'operator', id },
        changes: {
          username: { new: operator.username },
          displayName: { new: operator.displayName },
          status: { new: 'active' },
        },
      });
      await operators.insertAssignments(tx, id, [{ permissionSetId: setId, branchId }]);
      await context.audit.record(tx, actor, {
        action: 'operator.assignments_replaced',
        reason: REASON,
        entity: { type: 'operator', id },
        changes: {
          addedCount: { new: 1 },
          removedCount: { new: 0 },
          added: { new: assignmentKey(setId, branchId) },
        },
      });
      await seed.addMarker(tx, key, id);
      result.operatorsCreated.push({
        username: operator.username,
        temporaryPassword: credential.password,
      });
    }
    return result;
  });
}

async function createSet(
  context: SetupContext,
  tx: Transaction,
  actor: AuditContext,
  preset: PermissionSetPreset,
): Promise<string> {
  const id = await operators.insertSet(tx, preset.name);
  const keys = [...preset.permissions].sort();
  await operators.addSetItems(tx, id, keys);
  // Several audit rows for a long list, in the shape the API writes (permission-sets.audit.ts).
  const partCount = Math.max(1, Math.ceil(keys.length / AUDIT_KEY_GROUP));
  const changeId = uuidv7(Date.now());
  for (let part = 1; part <= partCount; part++) {
    const added = keys.slice((part - 1) * AUDIT_KEY_GROUP, part * AUDIT_KEY_GROUP);
    await context.audit.record(tx, actor, {
      action: 'permission_set.created',
      reason: REASON,
      entity: { type: 'permission_set', id },
      changes: {
        changeId: { new: changeId },
        part: { new: part },
        partCount: { new: partCount },
        added: { new: added.join(',') },
        ...(part > 1
          ? {}
          : {
              name: { new: preset.name },
              addedCount: { new: keys.length },
              removedCount: { new: 0 },
            }),
      },
    });
  }
  return id;
}

/**
 * Why a demo operator cannot be given the seeded set on that branch: a person has since deleted the
 * set, added an organization-level key to it, or archived the branch (ADR 0017).
 */
async function whyNotAssignable(
  tx: Transaction,
  permissionSetId: string,
  branchId: string,
): Promise<string | undefined> {
  const set = await operators.findSet(tx, permissionSetId);
  if (set === undefined || set.systemKey !== null) return 'its permission set was deleted';
  if (set.permissions.some(isOrganizationLevel)) {
    return 'its permission set now holds an organization-level permission';
  }
  const branch = await organizationRepository.findBranch(tx, branchId);
  return branch?.status === 'active' ? undefined : 'its branch is archived';
}
