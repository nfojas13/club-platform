import { PERMISSION_KEYS, type PermissionKey } from '@club/contracts';
import { z } from 'zod';
import { isStorableName, version } from './validation.js';

const name = z.string().refine(isStorableName);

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
