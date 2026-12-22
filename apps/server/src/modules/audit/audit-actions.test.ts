import { describe, expect, it } from 'vitest';
import { AuditActionRegistry, defineAuditAction } from './audit-actions.js';
import { AuditDefinitionError } from './audit-errors.js';

const base = { action: 'operator.updated', entityType: 'operator' } as const;

describe('defineAuditAction', () => {
  it('accepts a normal allow-list and freezes it', () => {
    const def = defineAuditAction({
      ...base,
      fields: {
        displayName: { type: 'string', maxLength: 100 },
        status: { type: 'enum', values: ['active', 'disabled'] },
        credentialChanged: { type: 'boolean' },
      },
    });
    expect(Object.isFrozen(def)).toBe(true);
    expect(Object.isFrozen(def.fields)).toBe(true);
  });

  it.each(['newPassword', 'tokenHash', 'apiKey', 'newPin'])('refuses the field %s', (name) => {
    expect(() =>
      defineAuditAction({ ...base, fields: { [name]: { type: 'string', maxLength: 10 } } }),
    ).toThrow(AuditDefinitionError);
  });

  it('allows a flag that names a secret only as boolean, number or timestamp', () => {
    expect(() =>
      defineAuditAction({
        ...base,
        fields: { passwordChangedAt: { type: 'string', maxLength: 30 } },
      }),
    ).toThrow(/boolean, integer, decimal or timestamp/);
    expect(() =>
      defineAuditAction({ ...base, fields: { passwordChangedAt: { type: 'timestamp' } } }),
    ).not.toThrow();
  });

  it.each([
    ['bad action', { action: 'Operator.Updated', entityType: 'operator', fields: {} }],
    ['bad entity', { action: 'a.b', entityType: 'Operator', fields: {} }],
    ['bad field name', { ...base, fields: { 'a-b': { type: 'boolean' } } }],
    ['zero length', { ...base, fields: { name: { type: 'string', maxLength: 0 } } }],
    ['huge length', { ...base, fields: { name: { type: 'string', maxLength: 5000 } } }],
    ['empty enum', { ...base, fields: { s: { type: 'enum', values: [] } } }],
    [
      'secret-looking enum value',
      { ...base, fields: { s: { type: 'enum', values: ['a'.repeat(64)] } } },
    ],
  ] as const)('refuses %s', (_name, def) => {
    expect(() => defineAuditAction(def)).toThrow(AuditDefinitionError);
  });
});

describe('AuditActionRegistry', () => {
  it('finds a registered action and refuses a second registration', () => {
    const registry = new AuditActionRegistry();
    registry.register({ ...base, fields: {} });
    expect(registry.get('operator.updated')?.entityType).toBe('operator');
    expect(registry.get('nothing.here')).toBeUndefined();
    expect(() => registry.register({ ...base, fields: {} })).toThrow(/twice/);
  });
});
