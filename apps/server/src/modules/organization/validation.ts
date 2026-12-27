import { WEB_IDLE_SIGN_OUT } from '@club/contracts';
import { z } from 'zod';
import { isStorableName, pageQuery, reason, version } from '../operators/index.js';

/** The contract's rules plus the database's hygiene rules, so that no name can become a 500. */
const name = z.string().refine(isStorableName);
/** Shape only; whether the zone exists is decided in the service. */
const timeZone = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_+/-]+$/);
const defaultLocale = z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/);

/** Strict: a request that carries `currency` is refused (`unknown_field`). */
export const updateOrganizationBody = z.strictObject({
  version,
  name: name.optional(),
  timeZone: timeZone.optional(),
  defaultLocale: defaultLocale.optional(),
  webIdleSignOutMinutes: z
    .number()
    .int()
    .min(WEB_IDLE_SIGN_OUT.minMinutes)
    .max(WEB_IDLE_SIGN_OUT.maxMinutes)
    .optional(),
});

export const createBranchBody = z.strictObject({
  code: z
    .string()
    .min(2)
    .max(16)
    .regex(/^[A-Z0-9][A-Z0-9_-]*$/),
  name,
});
export const updateBranchBody = z.strictObject({ version, name: name.optional() });
export const archiveBranchBody = z.strictObject({ version, reason: reason.optional() });

export const listBranchesQuery = z.strictObject({
  ...pageQuery.shape,
  status: z.enum(['active', 'archived']).optional(),
});
