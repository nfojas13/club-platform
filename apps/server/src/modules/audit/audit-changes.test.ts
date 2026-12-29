import { describe, expect, it } from 'vitest';
import { defineAuditAction } from './audit-actions.js';
import { buildChanges } from './audit-changes.js';
import { AuditRecordError } from './audit-errors.js';

const definition = defineAuditAction({
  action: 'operator.updated',
  entityType: 'operator',
  fields: {
    displayName: { type: 'string', maxLength: 20 },
    status: { type: 'enum', values: ['active', 'disabled'] },
    loginCount: { type: 'integer' },
    credentialChanged: { type: 'boolean' },
    lockedAt: { type: 'timestamp' },
    branchId: { type: 'uuid' },
  },
});

const refusal = (fn: () => unknown): string | undefined =>
  (() => {
    try {
      fn();
      return undefined;
    } catch (err) {
      expect(err).toBeInstanceOf(AuditRecordError);
      const e = err as AuditRecordError;
      return e.field === undefined ? e.code : `${e.code}:${e.field}`;
    }
  })();

describe('buildChanges', () => {
  it('keeps listed fields as old/new pairs and normalizes timestamps', () => {
    const { changes, dropped } = buildChanges(definition, {
      displayName: { old: 'Ann', new: 'Anna' },
      lockedAt: { new: new Date('2026-12-22T10:00:00Z') },
      credentialChanged: { new: true },
    });
    expect(dropped).toBe(0);
    expect(changes).toEqual({
      displayName: { old: 'Ann', new: 'Anna' },
      lockedAt: { new: '2026-12-22T10:00:00.000Z' },
      credentialChanged: { new: true },
    });
  });

  it('drops anything not on the allow-list, secrets included, and counts them', () => {
    const body = JSON.parse(
      '{"displayName":{"new":"Anna"},"password":{"new":"hunter2"},"newPin":"1234","__proto__":{"x":1},"unknown":1}',
    ) as Record<string, unknown>;
    const { changes, dropped } = buildChanges(definition, body);
    expect(changes).toEqual({ displayName: { new: 'Anna' } });
    expect(dropped).toBe(4);
    expect(JSON.stringify(changes)).not.toMatch(/hunter2|1234/);
  });

  it('does not read inherited properties', () => {
    const input = Object.create({ displayName: { new: 'inherited' } }) as Record<string, unknown>;
    expect(buildChanges(definition, input).changes).toEqual({});
  });

  it('withholds a legitimate string that looks like a secret instead of failing the change', () => {
    const { changes } = buildChanges(definition, {
      displayName: { old: 'Bearer Bob', new: '$argon2 fan' },
    });
    expect(changes).toEqual({
      displayName: { old: '[withheld]', new: '[withheld]', changed: true },
    });
  });

  it('has an empty document when nothing was supplied', () => {
    expect(buildChanges(definition, undefined)).toEqual({ changes: {}, dropped: 0 });
    expect(buildChanges(definition, {})).toEqual({ changes: {}, dropped: 0 });
  });

  it('gives a clear error, with the field name and never the value, for a bad field', () => {
    expect(refusal(() => buildChanges(definition, { loginCount: { new: '5' } }))).toBe(
      'invalid_field_value:loginCount',
    );
    expect(refusal(() => buildChanges(definition, { loginCount: { new: Infinity } }))).toBe(
      'invalid_field_value:loginCount',
    );
    expect(refusal(() => buildChanges(definition, { status: { new: 'gone' } }))).toBe(
      'invalid_field_value:status',
    );
    expect(refusal(() => buildChanges(definition, { branchId: { new: 'ABC' } }))).toBe(
      'invalid_field_value:branchId',
    );
    expect(refusal(() => buildChanges(definition, { lockedAt: { new: 'not a date' } }))).toBe(
      'invalid_field_value:lockedAt',
    );
    expect(refusal(() => buildChanges(definition, { credentialChanged: { new: 'yes' } }))).toBe(
      'invalid_field_value:credentialChanged',
    );
    expect(refusal(() => buildChanges(definition, { displayName: { new: 'x'.repeat(21) } }))).toBe(
      'value_too_long:displayName',
    );
    expect(refusal(() => buildChanges(definition, { displayName: { new: 'a\u0000b' } }))).toBe(
      'invalid_field_value:displayName',
    );
    expect(refusal(() => buildChanges(definition, { displayName: { new: 'a\ud800' } }))).toBe(
      'invalid_field_value:displayName',
    );
    expect(refusal(() => buildChanges(definition, { displayName: 'Anna' }))).toBe(
      'invalid_field_value:displayName',
    );
    expect(refusal(() => buildChanges(definition, { displayName: {} }))).toBe(
      'invalid_field_value:displayName',
    );
    expect(refusal(() => buildChanges(definition, [] as never))).toBe('invalid_changes');
  });

  it('refuses a document that is too large', () => {
    const big = defineAuditAction({
      action: 'big.thing',
      entityType: 'big',
      fields: Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [
          `f${String.fromCharCode(97 + i)}`,
          { type: 'string', maxLength: 2000 },
        ]),
      ),
    });
    const input = Object.fromEntries(
      Object.keys(big.fields).map((name) => [name, { new: 'x'.repeat(1500) }]),
    );
    expect(refusal(() => buildChanges(big, input))).toBe('changes_too_large');
  });

  it('allows null for a cleared value', () => {
    expect(buildChanges(definition, { displayName: { old: 'Ann', new: null } }).changes).toEqual({
      displayName: { old: 'Ann', new: null },
    });
  });

  it('keeps floats out of integer fields and measures the size in bytes', () => {
    const money = defineAuditAction({
      action: 'money.thing',
      entityType: 'money',
      fields: { amountCentavos: { type: 'integer' }, ratio: { type: 'decimal' } },
    });
    expect(buildChanges(money, { ratio: { new: 0.5 } }).changes).toEqual({ ratio: { new: 0.5 } });
    expect(refusal(() => buildChanges(money, { amountCentavos: { new: 10.5 } }))).toBe(
      'invalid_field_value:amountCentavos',
    );
    expect(refusal(() => buildChanges(money, { amountCentavos: { new: 2 ** 60 } }))).toBe(
      'invalid_field_value:amountCentavos',
    );
    // 6,000 characters of three bytes each are 18,000 bytes, over the 16 KiB cap, though only 6,000 long.
    const wide = defineAuditAction({
      action: 'wide.thing',
      entityType: 'wide',
      fields: Object.fromEntries(
        ['a', 'b', 'c'].map((n) => [`f${n}`, { type: 'string', maxLength: 2000 }]),
      ),
    });
    const text = '\u20AC'.repeat(2000);
    expect(
      refusal(() =>
        buildChanges(wide, { fa: { new: text }, fb: { new: text }, fc: { new: text } }),
      ),
    ).toBe('changes_too_large');
  });

  it('says whether a withheld value changed', () => {
    expect(
      buildChanges(definition, { displayName: { old: 'Bearer x', new: 'Bearer x' } }).changes,
    ).toEqual({ displayName: { old: '[withheld]', new: '[withheld]', changed: false } });
  });
});

describe('the uuids field type', () => {
  const list = defineAuditAction({
    action: 'customer.updated',
    entityType: 'customer',
    fields: { actorBranchIds: { type: 'uuids' } },
  });
  const id = '00000000-0000-7000-8000-000000000001';

  it('keeps a list of ids, an empty one included', () => {
    for (const value of [[], [id]]) {
      expect(buildChanges(list, { actorBranchIds: { new: value } }).changes).toEqual({
        actorBranchIds: { new: value },
      });
    }
  });

  it.each([
    ['one id, not a list', id],
    ['text in the list', [id, 'all']],
    ['a number in the list', [1]],
    ['a list inside the list', [[id]]],
    ['an object', { 0: id }],
  ])('refuses %s', (_name, value) => {
    expect(refusal(() => buildChanges(list, { actorBranchIds: { new: value } }))).toBe(
      'invalid_field_value:actorBranchIds',
    );
  });
});
