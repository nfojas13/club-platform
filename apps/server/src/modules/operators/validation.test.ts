import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor, idCursor, offsetCursor, sessionCursor } from './cursor.js';
import { OPERATOR_AUDIT_ACTIONS } from './operators.audit.js';
import { isCommonPassword } from './common-passwords.js';
import {
  OperatorIdPipe,
  changeStatusBody,
  createOperatorBody,
  displayName,
  hasForbiddenCharacter,
  listOperatorsQuery,
  replaceAssignmentsBody,
  resetPasswordBody,
  updateOperatorBody,
} from './validation.js';

const ID = '018f0000-0000-7000-8000-000000000001';

describe('hasForbiddenCharacter', () => {
  it.each(['\u0000', '\u0007', '\u007f', '\u0085', '\u200e', '\u202e', '\u2066', '\n'])(
    'refuses %j',
    (c) => {
      expect(hasForbiddenCharacter(`a${c}b`)).toBe(true);
    },
  );
  it.each(['plain', 'Ana Cruz', 'Ñandú', '日本語', 'emoji \u{1F600}', 'a\u00a0b'])(
    'allows %j',
    (text) => {
      expect(hasForbiddenCharacter(text)).toBe(false);
    },
  );
});

describe('request schemas', () => {
  it('create: username, display name and password are bounded; unknown keys are refused', () => {
    const ok = { username: 'anna.cruz', displayName: 'Anna', temporaryPassword: 'x'.repeat(10) };
    expect(createOperatorBody.safeParse(ok).success).toBe(true);
    for (const bad of [
      { ...ok, username: 'ab' },
      { ...ok, username: 'a'.repeat(65) },
      { ...ok, username: 'a b c' },
      { ...ok, displayName: ' ' },
      { ...ok, displayName: 'a'.repeat(101) },
      { ...ok, displayName: 'lone\ud800' },
      { ...ok, temporaryPassword: '' },
      { ...ok, temporaryPassword: 'x'.repeat(1025) },
      { ...ok, role: 'owner' },
    ]) {
      expect(createOperatorBody.safeParse(bad).success).toBe(false);
    }
    expect(displayName.safeParse('a'.repeat(100)).success).toBe(true);
  });

  it('version must be a positive integer', () => {
    for (const v of [0, -1, 1.5, '1', null, 2 ** 31]) {
      expect(updateOperatorBody.safeParse({ version: v }).success).toBe(false);
    }
    expect(updateOperatorBody.safeParse({ version: 1 }).success).toBe(true);
  });

  it('status changes need a reason; reset needs a password; assignments are bounded', () => {
    expect(changeStatusBody.safeParse({ version: 1 }).success).toBe(false);
    expect(changeStatusBody.safeParse({ version: 1, reason: 'a'.repeat(501) }).success).toBe(false);
    expect(changeStatusBody.safeParse({ version: 1, reason: 'ok' }).success).toBe(true);
    expect(resetPasswordBody.safeParse({ version: 1 }).success).toBe(false);
    const a = { permissionSetId: ID };
    expect(replaceAssignmentsBody.safeParse({ version: 1, assignments: [a] }).success).toBe(true);
    expect(
      replaceAssignmentsBody.safeParse({ version: 1, assignments: Array(101).fill(a) }).success,
    ).toBe(false);
    expect(
      replaceAssignmentsBody.safeParse({ version: 1, assignments: [{ permissionSetId: 'X' }] })
        .success,
    ).toBe(false);
    expect(
      replaceAssignmentsBody.safeParse({ version: 1, assignments: [{ ...a, extra: 1 }] }).success,
    ).toBe(false);
  });

  it('list query takes a numeric limit of 1 to 200 and known filters only', () => {
    expect(listOperatorsQuery.safeParse({ limit: '50', status: 'active', q: 'an' }).success).toBe(
      true,
    );
    for (const bad of [
      { limit: '0' },
      { limit: '201' },
      { limit: 'ten' },
      { status: 'x' },
      { z: 1 },
    ]) {
      expect(listOperatorsQuery.safeParse(bad).success).toBe(false);
    }
  });
});

describe('OperatorIdPipe', () => {
  it('passes a lower-case UUID and answers 404 to anything else', () => {
    const pipe = new OperatorIdPipe();
    expect(pipe.transform(ID)).toBe(ID);
    for (const bad of ['', 'abc', ID.toUpperCase(), undefined, 5, `${ID}x`]) {
      expect(() => pipe.transform(bad)).toThrowError(expect.objectContaining({ status: 404 }));
    }
  });
});

describe('cursors', () => {
  it('round-trip and refuse anything made up', () => {
    expect(decodeCursor(encodeCursor({ i: ID }), idCursor)).toEqual({ i: ID });
    expect(decodeCursor(encodeCursor({ o: 50 }), offsetCursor)).toEqual({ o: 50 });
    const t = '2026-12-22T10:00:00.123456Z';
    expect(decodeCursor(encodeCursor({ t, i: ID }), sessionCursor)).toEqual({ t, i: ID });
    for (const bad of [
      '',
      '!!',
      Buffer.from('{"i":5}').toString('base64url'),
      Buffer.from('x').toString('base64url'),
    ]) {
      expect(() => decodeCursor(bad, idCursor)).toThrowError(
        expect.objectContaining({
          status: 400,
          errors: [{ pointer: '/cursor', code: 'invalid_format' }],
        }),
      );
    }
    expect(() => decodeCursor(encodeCursor({ i: ID, extra: 1 }), idCursor)).toThrow();
  });
});

describe('audit allow-lists', () => {
  // ADR 0018: no field name may contain a secret noun, except the flag forms listed there.
  const SECRET =
    /password|secret|token|hash|apikey|credential|authorization|cookie|bearer|jwt|otp|cvv|(^|[^a-z])pin([^a-z]|$)/i;
  const FLAG_ENDING = /(Changed|ChangedAt|At|By|Count|Failures|Required|Enabled)$/;
  const actions = OPERATOR_AUDIT_ACTIONS.map((a) => a.action);

  it('has every action that the contract names for the operators API', () => {
    expect(actions.sort()).toEqual(
      [
        'operator.created',
        'operator.updated',
        'operator.password_reset',
        'operator.disabled',
        'operator.enabled',
        'operator_session.revoked_all',
        'operator.assignments_replaced',
      ].sort(),
    );
  });

  it('lists only plain field names, or secret-looking flags that cannot hold a string', () => {
    for (const definition of OPERATOR_AUDIT_ACTIONS) {
      expect(definition.entityType).toBe('operator');
      for (const [field, spec] of Object.entries(definition.fields)) {
        expect(field).toMatch(/^[a-z][A-Za-z0-9]{0,63}$/);
        if (SECRET.test(field)) {
          expect(field).toMatch(FLAG_ENDING);
          expect(['boolean', 'number', 'timestamp']).toContain(spec.type);
        }
        if (spec.type === 'string') expect(spec.maxLength).toBeLessThanOrEqual(2000);
      }
    }
  });
});

describe('common passwords', () => {
  it('knows its list and nothing else', () => {
    expect(isCommonPassword('password123')).toBe(true);
    expect(isCommonPassword('a perfectly fine one')).toBe(false);
  });
});
