import { PERMISSION_KEYS, type PermissionKey } from '@club/contracts';
import { z } from 'zod';
import { LONE_SURROGATE, hasForbiddenCharacter, version } from './validation.js';

/*
 * The name rules of the contract, plus those the database enforces on `permission_sets.name`
 * (migrations 0002 to 0004): without them a padded or invisible character would be a 500.
 */
const SPACE = String.raw`[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]`;
const PADDED = new RegExp(`^${SPACE}|${SPACE}$`, 'u');
const DOUBLE_SPACE = /[\s\u00a0]{2}/u;
// Alternatives, not one class: a class with combining marks is rejected by the linter.
const INVISIBLE =
  /[\u00ad\u061c\u115f\u1160\u200b-\u200d\u2028\u2029\u2060-\u206f\u3164\ufeff]|[\ufe00-\ufe0f]|[\u{e0000}-\u{e007f}]/u;

export function isStorableSetName(text: string): boolean {
  const length = [...text].length;
  return (
    length >= 1 &&
    length <= 100 &&
    !hasForbiddenCharacter(text) &&
    !LONE_SURROGATE.test(text) &&
    !PADDED.test(text) &&
    !DOUBLE_SPACE.test(text) &&
    !INVISIBLE.test(text)
  );
}

const name = z.string().refine(isStorableSetName);

/** Only keys of the catalogue, each once. An unknown key is 400 `invalid_value` at its position. */
const permissions = z
  .array(z.enum(PERMISSION_KEYS as readonly [PermissionKey, ...PermissionKey[]]))
  .max(200)
  .refine((keys) => new Set(keys).size === keys.length);

export const createPermissionSetBody = z.strictObject({ name, permissions });
export const updatePermissionSetBody = z.strictObject({
  version,
  name: name.optional(),
  permissions: permissions.optional(),
});

/** `?version=` of the delete. */
export const versionQuery = z.strictObject({
  version: z
    .string()
    .regex(/^\d{1,10}$/)
    .transform(Number)
    .pipe(version),
});
