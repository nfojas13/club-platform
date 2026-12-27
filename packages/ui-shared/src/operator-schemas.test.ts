/// <reference types="node" />
import { PERMISSION_KEYS } from '@club/contracts';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateForm } from './auth-schemas.js';
import {
  allBranchesOnly,
  assignmentsKey,
  createOperatorSchema,
  renameOperatorSchema,
  resetPasswordSchema,
  statusReasonSchema,
} from './operator-schemas.js';
import { branchNameSchema, createBranchSchema, organizationSchema } from './organization.js';
import { permissionSetNameSchema } from './permission-sets.js';

describe('operator forms', () => {
  it('trims names and reports one code per field', () => {
    const good = { displayName: ' Ana ', username: 'ana', temporaryPassword: 'x'.repeat(10) };
    expect(validateForm(createOperatorSchema, good)).toMatchObject({
      ok: true,
      data: { displayName: 'Ana' },
    });
    expect(
      validateForm(createOperatorSchema, {
        displayName: 'a\u202eb',
        username: 'a b',
        temporaryPassword: 'short',
      }),
    ).toEqual({
      ok: false,
      errors: {
        displayName: 'forbidden_characters',
        username: 'invalid_format',
        temporaryPassword: 'too_small',
      },
    });
  });

  it('refuses invisible characters in every kind of name, and keeps ordinary names', () => {
    const invisible = [0x200b, 0x200d, 0xfe0f, 0x00ad, 0x3164, 0x2800, 0xe0041].map((code) =>
      String.fromCodePoint(code),
    );
    for (const character of invisible) {
      const name = `a${character}b`;
      const refused = { ok: false };
      expect(validateForm(renameOperatorSchema, { displayName: name })).toEqual({
        ...refused,
        errors: { displayName: 'forbidden_characters' },
      });
      expect(validateForm(permissionSetNameSchema, { name })).toMatchObject(refused);
      expect(validateForm(branchNameSchema, { name })).toMatchObject(refused);
      expect(validateForm(createBranchSchema, { code: 'AB', name })).toMatchObject(refused);
      expect(validateForm(organizationSchema, { name, timeZone: 'UTC' })).toMatchObject(refused);
    }
    for (const name of ['Jo\u00f1a Dela Cruz', 'Juan\u2019s Caf\u00e9 & Games', 'Ana \u{1f600}']) {
      expect(validateForm(renameOperatorSchema, { displayName: name })).toMatchObject({ ok: true });
    }
  });

  it('refuses a blank reason and a password over 128 characters', () => {
    expect(validateForm(statusReasonSchema, { reason: '   ' })).toMatchObject({
      errors: { reason: 'required' },
    });
    expect(validateForm(resetPasswordSchema, { temporaryPassword: 'x'.repeat(129) })).toMatchObject(
      { errors: { temporaryPassword: 'too_big' } },
    );
  });
});

describe('assignments', () => {
  it('compares lists without regard to order, and tells all branches from one', () => {
    const a = { permissionSetId: 'a' };
    const b = { permissionSetId: 'b', branchId: 'x' };
    expect(assignmentsKey([a, b])).toBe(assignmentsKey([b, a]));
    expect(assignmentsKey([a])).not.toBe(assignmentsKey([{ ...a, branchId: 'x' }]));
  });

  it('knows which sets cannot be given for one branch', () => {
    expect(allBranchesOnly({ systemKey: 'owner', permissions: [] })).toBe(true);
    expect(allBranchesOnly({ permissions: ['operators.view'] })).toBe(true);
    expect(allBranchesOnly({ permissions: ['branches.view'] })).toBe(false);
  });
});

// ui-shared may not import @club/domain (boundary rules), so this reads its source as text.
describe('parity with @club/domain', () => {
  it('treats every permission key as the server does', () => {
    const source = readFileSync(
      path.join(import.meta.dirname, '../../domain/src/operator-access.ts'),
      'utf8',
    );
    const list = /ORGANIZATION_LEVEL_AREAS[^=]*=\s*\[([^\]]*)\]/.exec(source)?.[1] ?? '';
    const areas = [...list.matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(areas.length).toBeGreaterThan(0);
    for (const key of PERMISSION_KEYS) {
      expect(allBranchesOnly({ permissions: [key] }), key).toBe(areas.includes(key.split('.')[0]));
    }
  });
});
