import { Injectable, type PipeTransform } from '@nestjs/common';
import { z } from 'zod';
import { ProblemException } from '../../common/errors/problem.js';

/** No control or bidirectional-control characters (contract: DisplayName, names, reasons). */
export function hasForbiddenCharacter(text: string): boolean {
  for (const char of text) {
    const c = char.codePointAt(0) ?? 0;
    if (
      c <= 0x1f ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x200e ||
      c === 0x200f ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

export const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const entityId = z.string().regex(UUID_PATTERN);

export const username = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/);

export const displayName = z
  .string()
  .min(1)
  .max(100)
  .refine((s) => !hasForbiddenCharacter(s) && !LONE_SURROGATE.test(s) && s.trim().length > 0);

/** Length and strength are checked by the password policy (after NFKC); this only bounds the cost. */
export const temporaryPassword = z.string().min(1).max(1024);

export const version = z.number().int().min(1).max(2_147_483_647);

/** A reason goes to the audit log: text, not control characters. */
export const reason = z
  .string()
  .min(1)
  .max(500)
  .refine((s) => !hasForbiddenCharacter(s) && !LONE_SURROGATE.test(s) && s.trim().length > 0);

export const createOperatorBody = z.strictObject({
  username,
  displayName,
  temporaryPassword,
});
export const updateOperatorBody = z.strictObject({ version, displayName: displayName.optional() });
export const resetPasswordBody = z.strictObject({ version, temporaryPassword });
export const changeStatusBody = z.strictObject({ version, reason });
export const replaceAssignmentsBody = z.strictObject({
  version,
  assignments: z
    .array(z.strictObject({ permissionSetId: entityId, branchId: entityId.optional() }))
    .max(100),
});

const limit = z
  .string()
  .regex(/^\d{1,3}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(200));
const cursor = z.string().min(1).max(512);

export const listOperatorsQuery = z.strictObject({
  cursor: cursor.optional(),
  limit: limit.optional(),
  status: z.enum(['active', 'disabled']).optional(),
  // No NUL or other control character, no lone surrogate: PostgreSQL refuses them.
  q: z
    .string()
    .min(1)
    .max(100)
    .refine((s) => !hasForbiddenCharacter(s) && !LONE_SURROGATE.test(s))
    .optional(),
});
export const pageQuery = z.strictObject({ cursor: cursor.optional(), limit: limit.optional() });

export const DEFAULT_LIMIT = 50;

/** An id that is not a lower-case UUID names nothing: 404, so nothing is revealed. */
@Injectable()
export class OperatorIdPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
      throw new ProblemException(404, 'not_found');
    }
    return value;
  }
}
