import { describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';
import type { Database, Transaction } from '../../db/index.js';
import { AuditActionRegistry } from './audit-actions.js';
import { AuditContexts, SystemActor, type AuditContext } from './audit-context.js';
import { AuditService, type AuditEntryInput } from './audit.service.js';

const id = '0197c0a8-0000-7000-8000-000000000001';
const insert = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock('../../db/index.js', async (original) => ({
  ...(await original<typeof import('../../db/index.js')>()),
  isLiveTransaction: () => true,
}));
vi.mock('../../db/audit-repository.js', () => ({ auditRepository: { insert, search: vi.fn() } }));

const warn = vi.fn();
const registry = new AuditActionRegistry();
registry.register({
  action: 'thing.updated',
  entityType: 'thing',
  fields: { name: { type: 'string', maxLength: 20 } },
});
const service = new AuditService(
  {} as Database,
  registry,
  () => new Date('2026-12-22T10:00:00.123Z'),
  { warn } as unknown as Logger,
);
const tx = { db: {} } as unknown as Transaction;
const operator = AuditContexts.forPrincipal({
  actorType: 'operator',
  actorId: id,
  app: 'manager_web',
});

const valid: AuditEntryInput = { action: 'thing.updated', entity: { type: 'thing', id } };
const code = async (entry: AuditEntryInput, context: AuditContext = operator) =>
  service.record(tx, context, entry).then(
    () => 'recorded',
    (err: { code?: string }) => err.code,
  );

describe('AuditService.record validation (nothing reaches the database when refused)', () => {
  it('writes a valid entry once, with a UUIDv7 and the clock time', async () => {
    insert.mockClear();
    const recorded = await service.record(tx, operator, {
      ...valid,
      reason: 'Customer asked for a refund',
      changes: { name: { new: 'x' }, other: { new: 1 } },
    });
    expect(insert).toHaveBeenCalledTimes(1);
    expect(recorded.occurredAt).toBe('2026-12-22T10:00:00.123Z');
    expect(recorded.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(warn).toHaveBeenCalledWith({ action: 'thing.updated', dropped: 1 }, expect.any(String));
  });

  it('takes actor, app and device from the context only', async () => {
    insert.mockClear();
    const device = '0197c0a8-0000-7000-8000-0000000000dd';
    await service.record(
      tx,
      AuditContexts.forPrincipal({
        actorType: 'customer',
        actorId: id,
        app: 'client',
        deviceId: device,
      }),
      valid,
    );
    expect(insert).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        actorType: 'customer',
        actorId: id,
        app: 'client',
        deviceId: device,
      }),
    );
    insert.mockClear();
    await service.record(tx, SystemActor.for('billing-tick'), valid);
    expect(insert).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        actorType: 'system',
        actorId: null,
        app: 'server',
        deviceId: null,
      }),
    );
  });

  it.each([
    ['unknown action', { ...valid, action: 'nope.nope' }, 'unknown_action'],
    ['wrong entity type', { ...valid, entity: { type: 'other', id } }, 'entity_type_mismatch'],
    ['bad entity id', { ...valid, entity: { type: 'thing', id: 'x' } }, 'invalid_id'],
    ['empty reason', { ...valid, reason: '' }, 'invalid_reason'],
    ['long reason', { ...valid, reason: 'x'.repeat(501) }, 'invalid_reason'],
    ['reason with NUL', { ...valid, reason: 'a\u0000' }, 'invalid_reason'],
    ['reason with a secret', { ...valid, reason: 'token=abc123' }, 'reason_not_allowed'],
    ['bad branch id', { ...valid, branchId: 'x' }, 'invalid_id'],
    ['bad field value', { ...valid, changes: { name: { new: 5 } } }, 'invalid_field_value'],
  ] as const)('refuses %s', async (_name, entry, expected) => {
    insert.mockClear();
    expect(await code(entry)).toBe(expected);
    expect(insert).not.toHaveBeenCalled();
  });

  it('counts a reason in characters, as the database does, not in UTF-16 units', async () => {
    const emoji = '\u{1F3AE}';
    expect(await code({ ...valid, reason: emoji.repeat(500) })).toBe('recorded');
    expect(await code({ ...valid, reason: emoji.repeat(501) })).toBe('invalid_reason');
  });

  it('refuses a context that the factories did not issue', async () => {
    insert.mockClear();
    const forged = {
      actorType: 'operator',
      actorId: id,
      app: 'manager_web',
      deviceId: null,
    } as unknown as AuditContext;
    expect(await code(valid, forged)).toBe('invalid_context');
    expect(await code(valid, { ...operator })).toBe('invalid_context');
    expect(insert).not.toHaveBeenCalled();
  });
});
