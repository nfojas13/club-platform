/* eslint-disable @typescript-eslint/unbound-method -- the repository is a mocked object of vi.fn() */
import { PERMISSION_KEYS } from '@club/contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseQueryError, type Transaction } from '../../db/index.js';
import type { GrantRow, OperatorRow } from '../../db/operators-repository.js';
import { operatorsRepository as repo } from '../../db/operators-repository.js';
import { OperatorsService, translateDatabaseError } from './operators.service.js';
import type { AuditEntry } from './operators.tokens.js';

// The SQL is covered by the integration tests. These tests drive the rules with a fake repository,
// including one that the integration tests cannot reach: a last owner that the caller is not.
vi.mock('../../db/operators-repository.js', () => ({
  operatorsRepository: {
    lockSecurity: vi.fn(),
    find: vi.fn(),
    grantsOf: vi.fn(),
    countActiveOwnersExcept: vi.fn(),
    countActiveSessions: vi.fn(),
    disable: vi.fn(),
    enable: vi.fn(),
    setTemporaryPassword: vi.fn(),
  },
}));
const mocked = vi.mocked(repo);
const TX = { db: {} } as unknown as Transaction;

const CALLER = '00000000-0000-4000-8000-000000000001';
const TARGET = '00000000-0000-4000-8000-000000000002';
const principal = { operatorId: CALLER, sessionId: 's', app: 'manager_web' } as const;

const operator = (id: string, patch: Partial<OperatorRow> = {}): OperatorRow => ({
  id,
  username: `user-${id.slice(-1)}`,
  displayName: 'Someone',
  status: 'active',
  mustChangePassword: false,
  mustChangeBy: null,
  version: 3,
  ...patch,
});
const ownerGrant: GrantRow = {
  assignmentId: 'a',
  permissionSetId: 'owner-set',
  systemKey: 'owner',
  branchId: null,
  permissions: [],
};
const grant = (permissions: string[], branchId: string | null = null): GrantRow => ({
  assignmentId: 'g',
  permissionSetId: 'set',
  systemKey: null,
  branchId,
  permissions,
});

const entries: AuditEntry[] = [];
const service = new OperatorsService(
  {
    withTransaction: (_o: unknown, work: (tx: unknown) => unknown) => work({ db: {} }),
  } as never,
  { register: vi.fn(), record: (_tx, entry) => Promise.resolve(void entries.push(entry)) },
  { hash: () => Promise.resolve('$argon2id$v=19$stub') },
  (p) => p === 'password123',
  { temporaryPasswordHours: 72 },
);

function as(callerGrants: GrantRow[], targetGrants: GrantRow[], target: Partial<OperatorRow> = {}) {
  mocked.find.mockImplementation((_tx, id) =>
    Promise.resolve(id === CALLER ? operator(CALLER) : operator(TARGET, target)),
  );
  mocked.grantsOf.mockImplementation((_tx, id) =>
    Promise.resolve(id === CALLER ? callerGrants : targetGrants),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  entries.length = 0;
  mocked.countActiveSessions.mockResolvedValue(0);
});

describe('last owner', () => {
  const body = { version: 3, reason: 'because' };

  it('refuses to disable an owner when no other active owner remains, whoever asks', async () => {
    // An owner (by the rules) who is somehow the only one: the count excludes the target only.
    as([ownerGrant], [ownerGrant]);
    mocked.countActiveOwnersExcept.mockResolvedValue(0);
    await expect(service.disableIn(TX, principal, TARGET, body)).rejects.toMatchObject({
      code: 'last_owner_required',
      status: 409,
    });
    expect(mocked.disable).not.toHaveBeenCalled();
    expect(entries).toEqual([]);
  });

  it('disables an owner when another active owner remains, and audits once', async () => {
    as([ownerGrant], [ownerGrant]);
    mocked.countActiveOwnersExcept.mockResolvedValue(1);
    mocked.countActiveSessions.mockResolvedValue(2);
    await service.disableIn(TX, principal, TARGET, body);
    expect(mocked.disable).toHaveBeenCalledOnce();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: 'operator.disabled',
      reason: 'because',
      actor: { id: CALLER },
      changes: { sessionsRevokedCount: { new: 2 } },
    });
  });

  it('does not count a disabled owner as one to protect', async () => {
    as([ownerGrant], [ownerGrant], { status: 'disabled' });
    await expect(service.disableIn(TX, principal, TARGET, body)).rejects.toMatchObject({
      code: 'operator_already_disabled',
    });
    expect(mocked.countActiveOwnersExcept).not.toHaveBeenCalled();
  });
});

describe('order of the checks', () => {
  const body = { version: 3, reason: 'r' };

  it('takes the lock before it reads anything', async () => {
    as([ownerGrant], [grant(['hosts.view'])]);
    mocked.countActiveOwnersExcept.mockResolvedValue(1);
    await service.disableIn(TX, principal, TARGET, body);
    const lock = mocked.lockSecurity.mock.invocationCallOrder[0] as number;
    expect(lock).toBeLessThan(mocked.find.mock.invocationCallOrder[0] as number);
    expect(lock).toBeLessThan(mocked.grantsOf.mock.invocationCallOrder[0] as number);
  });

  it('refuses a caller who is gone, disabled or must change the password, before anything else', async () => {
    mocked.find.mockResolvedValue(undefined);
    await expect(service.disableIn(TX, principal, TARGET, body)).rejects.toMatchObject({
      status: 401,
    });
    mocked.find.mockResolvedValue(operator(CALLER, { status: 'disabled' }));
    await expect(service.disableIn(TX, principal, TARGET, body)).rejects.toMatchObject({
      status: 401,
    });
    mocked.find.mockResolvedValue(operator(CALLER, { mustChangePassword: true }));
    await expect(service.disableIn(TX, principal, TARGET, body)).rejects.toMatchObject({
      code: 'password_change_required',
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
    mocked.find.mockImplementation((_tx, id) =>
      Promise.resolve(id === CALLER ? operator(CALLER) : undefined),
    );
    mocked.grantsOf.mockResolvedValue([ownerGrant]);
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
    as([ownerGrant], [grant(['hosts.view'])], { status: 'disabled' });
    await expect(
      service.disableIn(TX, principal, TARGET, { version: 99, reason: 'r' }),
    ).rejects.toMatchObject({ code: 'stale_version' });
  });
});

describe('enable and reset', () => {
  it('enable needs a disabled target', async () => {
    as([ownerGrant], [grant(['hosts.view'])]);
    await expect(
      service.enableIn(TX, principal, TARGET, { version: 3, reason: 'r' }),
    ).rejects.toMatchObject({ code: 'operator_not_disabled' });
  });

  it('reset checks the policy against the target username and writes only a hash', async () => {
    as([ownerGrant], [grant(['hosts.view'])]);
    mocked.find.mockImplementation((_tx, id) =>
      Promise.resolve(
        id === CALLER ? operator(CALLER) : operator(TARGET, { username: 'a-long-username' }),
      ),
    );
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
    expect(JSON.stringify(entries)).not.toContain('a fine long phrase');
    expect(entries[0]?.changes).toMatchObject({ credentialChanged: { new: true } });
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
    as([grant([...PERMISSION_KEYS])], [ownerGrant]);
    await expect(
      service.resetPasswordIn(TX, principal, TARGET, {
        version: 3,
        temporaryPassword: 'a fine long phrase',
        passwordHash: 'h',
      }),
    ).rejects.toMatchObject({ code: 'owner_required' });
  });
});

describe('translateDatabaseError', () => {
  it('maps a duplicate username and a lock timeout, and leaves other errors alone', () => {
    expect(
      translateDatabaseError(new DatabaseQueryError('23505', 'operators_username_lower_key')),
    ).toMatchObject({ code: 'username_taken', status: 409 });
    expect(translateDatabaseError(new DatabaseQueryError('55P03'))).toMatchObject({
      code: 'operation_in_progress',
    });
    const other = new DatabaseQueryError('23505', 'something_else');
    expect(translateDatabaseError(other)).toBe(other);
    const plain = new Error('x');
    expect(translateDatabaseError(plain)).toBe(plain);
  });
});
