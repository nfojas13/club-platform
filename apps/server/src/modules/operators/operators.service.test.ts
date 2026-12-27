/* eslint-disable @typescript-eslint/unbound-method -- the repository and the services are mocked objects of vi.fn() */
import { PERMISSION_KEYS } from '@club/contracts';
import { buildGrants } from '@club/domain';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionSnapshot } from '../../auth/permissions/index.js';
import { ProblemException } from '../../common/errors/problem.js';
import { DatabaseQueryError, lockManagement, type Transaction } from '../../db/index.js';
import {
  operatorAdminRepository as repo,
  type OperatorRow,
} from '../../db/operator-admin-repository.js';
import { AuditRecordError } from '../audit/index.js';
import { OperatorsService, translateError } from './operators.service.js';

// The SQL is covered by the integration tests. These tests drive the rules with fakes, including
// cases that the integration tests cannot reach: a last owner that the caller is not.
vi.mock('../../db/operator-admin-repository.js', () => ({
  operatorAdminRepository: {
    find: vi.fn(),
    sessionApp: vi.fn(),
    countActiveOwnersExcept: vi.fn(),
    countActiveSessions: vi.fn(),
    disable: vi.fn(),
    enable: vi.fn(),
    setTemporaryPassword: vi.fn(),
    assignmentsOf: vi.fn(),
    lockBranches: vi.fn(),
    deleteAssignments: vi.fn(),
    insertAssignments: vi.fn(),
    touchForAssignments: vi.fn(),
    setsByIds: vi.fn(() => Promise.resolve([])),
  },
}));
vi.mock('../../db/management-lock.js', () => ({
  lockManagement: vi.fn(),
  MANAGEMENT_LOCK_NAME: 'club.management',
}));
const mocked = vi.mocked(repo);
const TX = { db: {} } as unknown as Transaction;

const CALLER = '00000000-0000-4000-8000-000000000001';
const TARGET = '00000000-0000-4000-8000-000000000002';
const principal = { operatorId: CALLER, sessionId: 's', authVersion: 7 } as const;

const operator = (id: string, patch: Partial<OperatorRow> = {}): OperatorRow => ({
  id,
  username: `user-${id.slice(-1)}`,
  displayName: 'Someone',
  status: 'active',
  mustChangePassword: false,
  mustChangeBy: null,
  mustChangeExpired: false,
  version: 3,
  ...patch,
});

type Row = { branchId: string | null; systemKey: string | null; keys: string[] };
const ownerRow: Row = { branchId: null, systemKey: 'owner', keys: [] };
const grant = (keys: string[], branchId: string | null = null): Row => ({
  branchId,
  systemKey: null,
  keys,
});
const CATALOGUE = new Set<string>(PERMISSION_KEYS);
const grantsOf = (rows: Row[]) => buildGrants(CATALOGUE, rows);

const audits: { context: unknown; entry: Record<string, unknown> }[] = [];
const permissions = {
  loadForUpdateIn: vi.fn(),
  loadTargetGrantsIn: vi.fn(),
  loadSetsForGrantIn: vi.fn(),
  loadIn: vi.fn(),
};
const sessions = { revokeAllOfOperator: vi.fn(), endIdleSessions: vi.fn() };
const service = new OperatorsService(
  {
    withTransaction: (_o: unknown, work: (tx: unknown) => unknown) => work({ db: {} }),
  } as never,
  permissions as never,
  {
    registry: { register: vi.fn() },
    record: (_tx: unknown, context: unknown, entry: Record<string, unknown>) =>
      Promise.resolve(void audits.push({ context, entry })),
  } as never,
  sessions as never,
  { hash: () => Promise.resolve('$argon2id$v=19$stub') } as never,
  {} as never,
  {} as never,
  { temporaryPasswordHours: 72 },
  {} as never,
);

function as(callerRows: Row[], targetRows: Row[], target: Partial<OperatorRow> = {}) {
  permissions.loadForUpdateIn.mockResolvedValue(
    new PermissionSnapshot(CALLER, grantsOf(callerRows)),
  );
  permissions.loadTargetGrantsIn.mockImplementation((_tx: unknown, id: string) => {
    if (id !== TARGET && id !== CALLER) throw new ProblemException(404, 'not_found');
    return Promise.resolve({
      operatorId: id,
      status: target.status ?? 'active',
      authVersion: 1,
      grants: grantsOf(id === CALLER ? callerRows : targetRows),
    });
  });
  mocked.find.mockImplementation((_tx, id) =>
    Promise.resolve(id === CALLER ? operator(CALLER) : operator(TARGET, target)),
  );
  mocked.sessionApp.mockResolvedValue('manager_web');
}

beforeEach(() => {
  vi.clearAllMocks();
  audits.length = 0;
  mocked.countActiveSessions.mockResolvedValue(0);
});

describe('last owner', () => {
  const body = { version: 3, reason: 'because' };

  it('refuses to disable an owner when no other active owner remains, whoever asks', async () => {
    // An owner (by the rules) who is somehow the only one: the count excludes the target only.
    as([ownerRow], [ownerRow]);
    mocked.countActiveOwnersExcept.mockResolvedValue(0);
    await expect(service.disableIn(TX, principal, TARGET, body)).rejects.toMatchObject({
      code: 'last_owner_required',
      status: 409,
    });
    expect(mocked.disable).not.toHaveBeenCalled();
    expect(audits).toEqual([]);
  });

  it('disables an owner when another active owner remains, and audits once', async () => {
    as([ownerRow], [ownerRow]);
    mocked.countActiveOwnersExcept.mockResolvedValue(1);
    mocked.countActiveSessions.mockResolvedValue(2);
    await service.disableIn(TX, principal, TARGET, body);
    expect(mocked.disable).toHaveBeenCalledOnce();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.entry).toMatchObject({
      action: 'operator.disabled',
      reason: 'because',
      changes: { sessionsRevokedCount: { new: 2 } },
    });
  });

  it('does not count a disabled owner as one to protect', async () => {
    as([ownerRow], [ownerRow], { status: 'disabled' });
    await expect(service.disableIn(TX, principal, TARGET, body)).rejects.toMatchObject({
      code: 'operator_already_disabled',
    });
    expect(mocked.countActiveOwnersExcept).not.toHaveBeenCalled();
  });
});

describe('order of the checks', () => {
  const body = { version: 3, reason: 'r' };

  it('takes the management lock first, then the caller, then the target', async () => {
    as([ownerRow], [grant(['hosts.view'])]);
    mocked.countActiveOwnersExcept.mockResolvedValue(1);
    await service.disableIn(TX, principal, TARGET, body);
    const lock = vi.mocked(lockManagement).mock.invocationCallOrder[0] as number;
    const caller = permissions.loadForUpdateIn.mock.invocationCallOrder[0] as number;
    const target = permissions.loadTargetGrantsIn.mock.invocationCallOrder[0] as number;
    expect(lock).toBeLessThan(caller);
    expect(caller).toBeLessThan(target);
    // The caller is re-read with the session and the auth_version of the token.
    expect(permissions.loadForUpdateIn).toHaveBeenCalledWith(TX, CALLER, {
      authVersion: 7,
      sessionId: 's',
    });
  });

  it('refuses a caller whose session or auth_version no longer matches, before reading the target', async () => {
    // loadForUpdateIn answers undefined for a disabled operator, a dead session or another auth_version.
    permissions.loadForUpdateIn.mockResolvedValue(undefined);
    await expect(service.disableIn(TX, principal, TARGET, body)).rejects.toMatchObject({
      status: 401,
    });
    expect(permissions.loadTargetGrantsIn).not.toHaveBeenCalled();
    expect(mocked.disable).not.toHaveBeenCalled();
  });

  it('refuses a caller who must change the password or whose temporary password ended', async () => {
    permissions.loadForUpdateIn.mockResolvedValue(
      new PermissionSnapshot(CALLER, grantsOf([ownerRow]), {
        changeRequired: true,
        expired: false,
      }),
    );
    await expect(service.disableIn(TX, principal, TARGET, body)).rejects.toMatchObject({
      code: 'password_change_required',
    });
    permissions.loadForUpdateIn.mockResolvedValue(
      new PermissionSnapshot(CALLER, grantsOf([ownerRow]), { changeRequired: true, expired: true }),
    );
    await expect(service.disableIn(TX, principal, TARGET, body)).rejects.toMatchObject({
      code: 'temporary_password_expired',
    });
    expect(mocked.disable).not.toHaveBeenCalled();
  });

  it('wants operators.manage for all branches, not one branch', async () => {
    as([grant(['operators.manage'], 'branch-1')], [grant(['hosts.view'])]);
    await expect(service.disableIn(TX, principal, TARGET, body)).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('answers 404 for an unknown target and checks self before the version', async () => {
    as([ownerRow], [ownerRow]);
    permissions.loadTargetGrantsIn.mockImplementation((_tx: unknown, id: string) =>
      id === CALLER
        ? Promise.resolve({
            operatorId: CALLER,
            status: 'active',
            authVersion: 1,
            grants: grantsOf([ownerRow]),
          })
        : Promise.reject(new ProblemException(404, 'not_found')),
    );
    await expect(service.disableIn(TX, principal, TARGET, body)).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      service.disableIn(TX, principal, CALLER, { version: 99, reason: 'r' }),
    ).rejects.toMatchObject({ code: 'cannot_modify_self' });
  });

  it('checks the target rule before the version, and the version before the state', async () => {
    as([grant(['operators.manage'])], [grant(['operators.manage', 'payments.take'])]);
    await expect(
      service.disableIn(TX, principal, TARGET, { version: 99, reason: 'r' }),
    ).rejects.toMatchObject({ code: 'target_outranks_caller' });
    as([ownerRow], [grant(['hosts.view'])], { status: 'disabled' });
    await expect(
      service.disableIn(TX, principal, TARGET, { version: 99, reason: 'r' }),
    ).rejects.toMatchObject({ code: 'stale_version' });
  });
});

describe('enable and reset', () => {
  it('enable needs a disabled target', async () => {
    as([ownerRow], [grant(['hosts.view'])]);
    await expect(
      service.enableIn(TX, principal, TARGET, { version: 3, reason: 'r' }),
    ).rejects.toMatchObject({ code: 'operator_not_disabled' });
  });

  it('reset checks the policy against the target username and writes only a hash', async () => {
    as([ownerRow], [grant(['hosts.view'])], { username: 'a-long-username' });
    await expect(
      service.resetPasswordIn(TX, principal, TARGET, {
        version: 3,
        temporaryPassword: 'A-Long-Username',
        passwordHash: '$argon2id$x',
      }),
    ).rejects.toMatchObject({
      errors: [{ pointer: '/temporaryPassword', code: 'password_too_weak' }],
    });
    expect(mocked.setTemporaryPassword).not.toHaveBeenCalled();
    mocked.find.mockImplementation((_tx, id) =>
      Promise.resolve(
        id === CALLER
          ? operator(CALLER)
          : operator(TARGET, {
              username: 'a-long-username',
              mustChangeBy: '2030-01-01T00:00:00.000Z',
            }),
      ),
    );
    await service.resetPasswordIn(TX, principal, TARGET, {
      version: 3,
      temporaryPassword: 'a fine long phrase',
      passwordHash: '$argon2id$hash',
    });
    expect(mocked.setTemporaryPassword).toHaveBeenCalledWith(
      expect.anything(),
      TARGET,
      '$argon2id$hash',
      72,
    );
    expect(JSON.stringify(audits)).not.toContain('a fine long phrase');
    expect(audits[0]?.entry.changes).toMatchObject({ credentialChanged: { new: true } });
  });

  it('hashTemporaryPassword refuses short, long and common passwords before hashing', async () => {
    await expect(service.hashTemporaryPassword('short')).rejects.toMatchObject({
      errors: [{ pointer: '/temporaryPassword', code: 'too_small' }],
    });
    await expect(service.hashTemporaryPassword('x'.repeat(200))).rejects.toMatchObject({
      errors: [{ pointer: '/temporaryPassword', code: 'too_big' }],
    });
    await expect(service.hashTemporaryPassword('Password123')).rejects.toMatchObject({
      errors: [{ pointer: '/temporaryPassword', code: 'password_too_weak' }],
    });
    await expect(service.hashTemporaryPassword('a perfectly fine one')).resolves.toMatch(
      /^\$argon2id\$/,
    );
  });

  it('the Owner set counts as every permission in the target rule', async () => {
    // A caller with every key but no Owner set still is not an owner, so cannot touch one.
    as([grant([...PERMISSION_KEYS])], [ownerRow]);
    await expect(
      service.resetPasswordIn(TX, principal, TARGET, {
        version: 3,
        temporaryPassword: 'a fine long phrase',
        passwordHash: 'h',
      }),
    ).rejects.toMatchObject({ code: 'owner_required' });
  });
});

describe('translateError', () => {
  it('maps a duplicate username and a lock timeout, and leaves other errors alone', () => {
    expect(
      translateError(new DatabaseQueryError('23505', 'operators_username_lower_key')),
    ).toMatchObject({ code: 'username_taken', status: 409 });
    expect(translateError(new DatabaseQueryError('55P03'))).toMatchObject({
      code: 'operation_in_progress',
    });
    const other = new DatabaseQueryError('23505', 'something_else');
    expect(translateError(other)).toBe(other);
    const plain = new Error('x');
    expect(translateError(plain)).toBe(plain);
  });

  it('leaves an audit refusal alone: the problem filter answers a secret-looking reason (422)', () => {
    const refused = new AuditRecordError('reason_not_allowed');
    expect(translateError(refused)).toBe(refused);
  });
});

describe('replacing assignments', () => {
  const set = (id: string, systemKey: string | null, keys: string[]) => ({ id, systemKey, keys });
  const replace = (current: { id: string; permissionSetId: string; branchId: null }[]) => {
    mocked.assignmentsOf.mockResolvedValue(current.map((c) => ({ ...c, operatorId: TARGET })));
    mocked.lockBranches.mockResolvedValue([]);
    return service.replaceAssignments(principal, TARGET, { version: 3, assignments: [] });
  };
  // replaceAssignments opens its own transaction through the fake database.

  it('refuses to remove the Owner set when no other active owner remains (last_owner_required)', async () => {
    as([ownerRow], [ownerRow]);
    permissions.loadSetsForGrantIn.mockResolvedValue([set('own', 'owner', [])]);
    mocked.countActiveOwnersExcept.mockResolvedValue(0);
    await expect(
      replace([{ id: 'a1', permissionSetId: 'own', branchId: null }]),
    ).rejects.toMatchObject({
      code: 'last_owner_required',
      status: 409,
    });
    expect(mocked.deleteAssignments).not.toHaveBeenCalled();
    expect(audits).toEqual([]);
  });

  it('removes the Owner set when another active owner remains', async () => {
    as([ownerRow], [ownerRow]);
    permissions.loadSetsForGrantIn.mockResolvedValue([set('own', 'owner', [])]);
    permissions.loadIn.mockResolvedValue(undefined);
    sessions.revokeAllOfOperator.mockResolvedValue([]);
    mocked.countActiveOwnersExcept.mockResolvedValue(1);
    await replace([{ id: 'a1', permissionSetId: 'own', branchId: null }]);
    expect(mocked.deleteAssignments).toHaveBeenCalledOnce();
  });

  it('refuses a removal of something the caller could not have given (cannot_grant_permission)', async () => {
    // The target rule passes (the target's grants, as loaded, are covered); the removed set holds a
    // key the caller lacks. The checks are independent, and this is the one for removals.
    as([grant(['operators.manage'])], []);
    permissions.loadSetsForGrantIn.mockResolvedValue([set('s1', null, ['payments.take'])]);
    await expect(
      replace([{ id: 'a1', permissionSetId: 's1', branchId: null }]),
    ).rejects.toMatchObject({
      code: 'cannot_grant_permission',
      status: 403,
    });
    expect(mocked.deleteAssignments).not.toHaveBeenCalled();
  });
});
