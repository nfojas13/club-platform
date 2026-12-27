import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PermissionService } from '../../auth/permissions/index.js';
import { authRepository } from '../../db/auth-repository.js';
import type { Database, Transaction, TransactionOptions } from '../../db/index.js';
import { CurrentOperatorService } from './current-operator.service.js';

const principal = { operatorId: 'o', sessionId: 's', authVersion: 3 };
const tx = {} as Transaction;
const options: TransactionOptions[] = [];
const database = {
  withTransaction: (o: TransactionOptions, work: (t: Transaction) => Promise<unknown>) => {
    options.push(o);
    return work(tx);
  },
} as unknown as Database;

const service = (access: { operatorId: string } | undefined) => {
  const loadIn = vi.fn().mockResolvedValue(access);
  return {
    loadIn,
    current: new CurrentOperatorService(database, { loadIn } as unknown as PermissionService),
  };
};

const row = {
  id: 'o',
  username: 'maria',
  displayName: 'Maria',
  passwordHash: '$argon2id$secret',
  status: 'active',
  mustChangePassword: true,
  mustChangeBy: null,
  temporaryPasswordExpired: false,
  authVersion: 3,
};
const data = {
  organization: { name: 'P', currency: 'PHP', timeZone: 'Asia/Manila', defaultLocale: 'en' },
  assignments: [],
  items: [],
  branches: [],
};

afterEach(() => {
  vi.restoreAllMocks();
  options.length = 0;
});

describe('CurrentOperatorService', () => {
  it('checks the session and auth_version again in the snapshot it reads the profile from', async () => {
    const find = vi.spyOn(authRepository, 'findOperatorById').mockResolvedValue(row);
    vi.spyOn(authRepository, 'profileData').mockResolvedValue(data);
    const { current, loadIn } = service({ operatorId: 'o' });

    const profile = await current.read(principal);

    expect(options).toEqual([{ isolation: 'repeatable read', readOnly: true }]);
    expect(loadIn).toHaveBeenCalledWith(tx, 'o', { sessionId: 's', authVersion: 3 });
    expect(find).toHaveBeenCalledWith(tx, 'o');
    expect(profile).toMatchObject({ id: 'o', sessionId: 's', mustChangePassword: true });
    expect(JSON.stringify(profile)).not.toContain('argon2');
  });

  it('answers 401, reading nothing, when access ended after the guard let the request in', async () => {
    const find = vi.spyOn(authRepository, 'findOperatorById');
    const read = vi.spyOn(authRepository, 'profileData');

    await expect(service(undefined).current.read(principal)).rejects.toMatchObject({
      status: 401,
      code: 'unauthenticated',
    });
    expect(find).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});
