import { z } from 'zod';
import { displayName, entityId, pageQuery, version } from '../operators/index.js';

export { pageQuery };

const stationNumber = z.number().int().min(1).max(9999);
const cell = z.number().int().min(0).max(999);
const items = z
  .array(
    z.strictObject({
      stationId: entityId,
      x: cell,
      y: cell,
      rotation: z.number().int().min(0).max(359),
    }),
  )
  .max(500);

export const createHostGroupBody = z.strictObject({ name: displayName });
export const updateHostGroupBody = z.strictObject({ version, name: displayName });

export const listStationsQuery = pageQuery.extend({
  includeRetired: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});
export const updateStationBody = z.strictObject({
  version,
  number: stationNumber.optional(),
  name: displayName.optional(),
  hostGroupId: entityId.nullable().optional(),
  lockMode: z.enum(['follow_image', 'lock_on', 'lock_off']).optional(),
  trialReleaseMinutes: z.number().int().min(1).max(60).nullable().optional(),
});

export const createLayoutBody = z.strictObject({ name: displayName, items: items.optional() });
export const updateLayoutBody = z.strictObject({
  version,
  name: displayName.optional(),
  items: items.optional(),
});

/** `?version=` of a delete. */
export const versionQuery = z.strictObject({
  version: z
    .string()
    .regex(/^\d{1,10}$/)
    .transform(Number)
    .pipe(version),
});
