import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Database, Transaction } from '../../db/index.js';
import { organizationRepository } from '../../db/organization-repository.js';
import { OrganizationService, TIME_ZONE_LIST_TTL_MS } from './organization.service.js';

const database = {
  withTransaction: (_options: unknown, work: (tx: Transaction) => unknown) =>
    work({} as Transaction),
} as unknown as Database;

/** Only the database is used by the list. */
const service = () => {
  const unused = undefined as never;
  return new OrganizationService(
    database,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
  );
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the time zone list', () => {
  it('reads the database once per TTL', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
    const read = vi
      .spyOn(organizationRepository, 'timeZoneNames')
      .mockResolvedValue(['Asia/Manila', 'Asia/Calcutta']);
    const list = service();
    const expected = { timeZones: ['Asia/Manila', 'UTC'] };

    expect(await Promise.all([list.listTimeZones(), list.listTimeZones()])).toEqual([
      expected,
      expected,
    ]);
    clock.mockReturnValue(1000 + TIME_ZONE_LIST_TTL_MS - 1);
    expect(await list.listTimeZones()).toEqual(expected);
    expect(read).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(1000 + TIME_ZONE_LIST_TTL_MS);
    await list.listTimeZones();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed read', async () => {
    const read = vi
      .spyOn(organizationRepository, 'timeZoneNames')
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue([]);
    const list = service();
    await expect(list.listTimeZones()).rejects.toThrow('down');
    expect(await list.listTimeZones()).toEqual({ timeZones: ['UTC'] });
    expect(read).toHaveBeenCalledTimes(2);
  });
});
