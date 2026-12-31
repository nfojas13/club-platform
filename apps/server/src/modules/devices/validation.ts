import { isUsableMacAddress } from '@club/domain';
import { z } from 'zod';
import { MIN_MEMBER_PASSWORD_LENGTH, checkNewPassword } from '../auth/index.js';
import { entityId, pageQuery, version } from '../operators/index.js';

/* The contract's written forms (places.schema.json). The values are never echoed or logged. */

const SETUP_KEY = /^[A-Za-z0-9_-]{43}$/;
const CLIENT_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}(\.\d{1,5})?$/;
const COMPUTER_NAME = /^[A-Za-z0-9._-]{1,63}$/;

export const helloBody = z.strictObject({
  setupKey: z.string().regex(SETUP_KEY),
  // Not the written form, all zero, broadcast or multicast: `invalid_value` (contract).
  macAddress: z.string().refine(isUsableMacAddress),
  clientVersion: z.string().regex(CLIENT_VERSION),
  computerName: z.string().regex(COMPUTER_NAME).optional(),
});

const BOOT_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const tokenBody = z.strictObject({
  setupKey: z.string().regex(SETUP_KEY),
  macAddress: z.string().refine(isUsableMacAddress),
  bootId: z.string().regex(BOOT_ID),
  clientVersion: z.string().regex(CLIENT_VERSION),
});

export const deviceListQuery = pageQuery.extend({
  status: z.enum(['active', 'blocked', 'removed']).optional(),
});

export const changeDeviceBody = z.strictObject({ version });

export const replaceDeviceBody = z.strictObject({ version, stationId: entityId });

export const proofQuery = z.strictObject({
  keyId: z.string().regex(/^[0-9a-f]{16}$/),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{22,43}$/),
});

export const pcSettingsBody = z.strictObject({
  version,
  guestSignInEnabled: z.boolean().optional(),
  offlineTimeoutSeconds: z.number().int().min(60).max(600).optional(),
  defaultHostGroupId: entityId.nullable().optional(),
});

/** Lengths count characters (code points), as the contract does. */
const characters = (min: number, max: number) => (value: string) => {
  const length = [...value].length;
  return length >= min && length <= max;
};

export const staffCodeBody = z.strictObject({
  version,
  // 8 characters also after the normalization the hash applies.
  staffCode: z
    .string()
    .refine(characters(8, 64))
    .refine((value) => [...value.normalize('NFKC')].length >= 8),
});

/** Each character one up, or one down, from the one before; after 9 may come 0. */
const sequential = (points: readonly number[], step: 1 | -1) =>
  points.every((point, i) => {
    const before = points[i - 1];
    if (before === undefined || point - before === step) return true;
    const digit = (value: number) => value >= 0x30 && value <= 0x39;
    return digit(point) && digit(before) && point - before === -9 * step;
  });

/**
 * A staff code that is guessed early: one the password policy refuses (a common one, at the member
 * length of 8), one character repeated, or a run such as `abcdefgh` or `87654321`.
 */
export function isWeakStaffCode(staffCode: string): boolean {
  const policy = checkNewPassword(
    staffCode,
    { username: '', displayName: '' },
    MIN_MEMBER_PASSWORD_LENGTH,
  );
  if (policy !== undefined) return true;
  const points = Array.from(
    staffCode.normalize('NFKC').toLowerCase(),
    (c) => c.codePointAt(0) ?? 0,
  );
  return new Set(points).size === 1 || sequential(points, 1) || sequential(points, -1);
}

/** Only the maximum is checked, so that every wrong code counts. */
export const staffUnlockBody = z.strictObject({ staffCode: z.string().refine(characters(1, 64)) });

/** As the contract's `Username`. */
const username = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/);
/** Only the maximum is checked, so that every wrong password counts. */
const typedPassword = z.string().min(1).max(128);

export const clientLoginBody = z.strictObject({ username, password: typedPassword });

export const clientChangePasswordBody = z.strictObject({
  username,
  currentPassword: typedPassword,
  // The policy answers with its own codes; this only bounds the input.
  newPassword: z.string().min(1).max(512),
});

export const clientLogoutBody = z.strictObject({
  sessionId: entityId,
  signedOutOffline: z.boolean().optional(),
});

export const startSessionBody = z
  .strictObject({ kind: z.enum(['member', 'guest']), customerId: entityId.optional() })
  .superRefine(({ kind, customerId }, ctx) => {
    // Required for a member, refused for a guest.
    if (kind === 'member' && customerId === undefined) {
      ctx.addIssue({ code: 'invalid_type', expected: 'string', path: ['customerId'] });
    }
    if (kind === 'guest' && customerId !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['customerId'] });
    }
  });

export const endSessionBody = z.strictObject({ version });

/** Line breaks are allowed; control and bidirectional characters and lone surrogates are not. */
const MESSAGE_FORBIDDEN = new RegExp(
  String.raw`[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\p{Surrogate}]`,
  'u',
);

export const stationCommandBody = z
  .strictObject({
    type: z.enum(['lock', 'unlock', 'message', 'restart', 'shutdown', 'wake']),
    message: z
      .string()
      .refine(characters(1, 300))
      .refine((value) => !MESSAGE_FORBIDDEN.test(value))
      .optional(),
  })
  .superRefine(({ type, message }, ctx) => {
    if (type === 'message' && message === undefined) {
      ctx.addIssue({ code: 'invalid_type', expected: 'string', path: ['message'] });
    }
    if (type !== 'message' && message !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['message'] });
    }
  });

export const serviceStateBody = z.strictObject({
  version,
  serviceState: z.enum(['in_service', 'maintenance']),
});
