import { z } from 'zod';
import { ACTION_PATTERN, ENTITY_TYPE_PATTERN, UUID_PATTERN } from './audit-patterns.js';

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:[0-5]\d(\.\d{1,6})?Z$/;

/**
 * A UTC timestamp that is a real date and that PostgreSQL will read: JavaScript turns February 30
 * into March 2 and PostgreSQL refuses it, so the date is compared after a round trip.
 */
export function isRealUtcTimestamp(value: string): boolean {
  if (!TIMESTAMP.test(value)) return false;
  const whole = value.slice(0, 19);
  const date = new Date(`${whole}Z`);
  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().startsWith(whole) &&
    date.getUTCFullYear() >= 1970
  );
}

/** The time padded to six fraction digits, so that two of them compare as text, to the microsecond. */
export const microKey = (value: string): string =>
  value.replace(
    /(\.\d+)?Z$/,
    (_m, fraction: string | undefined) => `${(fraction ?? '.').padEnd(7, '0')}Z`,
  );

const entityId = z.string().regex(UUID_PATTERN);
const timestamp = z.string().refine(isRealUtcTimestamp);

/**
 * Query of `GET /audit-log`: the contract's parameters, plus `action` (a contract change is
 * proposed). Every object is strict, so an unknown parameter is a 400.
 */
export const auditListQuerySchema = z
  .strictObject({
    cursor: z.string().min(1).max(512).optional(),
    limit: z
      .string()
      .regex(/^\d{1,3}$/)
      .transform(Number)
      .pipe(z.number().int().min(1).max(200))
      .optional(),
    branchId: entityId.optional(),
    entityType: z.string().regex(ENTITY_TYPE_PATTERN).max(64).optional(),
    entityId: entityId.optional(),
    actorId: entityId.optional(),
    action: z.string().regex(ACTION_PATTERN).max(100).optional(),
    from: timestamp.optional(),
    to: timestamp.optional(),
  })
  .superRefine((query, ctx) => {
    if (
      query.from !== undefined &&
      query.to !== undefined &&
      microKey(query.from) >= microKey(query.to)
    ) {
      ctx.addIssue({ code: 'custom', path: ['from'], message: 'empty range' });
    }
  });

export type AuditListQueryInput = z.output<typeof auditListQuerySchema>;
