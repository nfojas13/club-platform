import { z } from 'zod';
import { UUID_PATTERN } from './audit-patterns.js';
import { isRealUtcTimestamp } from './audit-query.js';
import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';

export interface AuditCursor {
  /** The row's own `occurred_at`, with all six digits of microseconds. */
  readonly occurredAt: string;
  readonly id: string;
}

const cursorSchema = z.strictObject({
  t: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
  i: z.string().regex(UUID_PATTERN),
});

/**
 * The position after the last row of a page, as an opaque string. It names a place, not a
 * permission: every filter and the caller's scope apply again to the next page, so a made-up
 * cursor reveals nothing that the caller could not list anyway.
 */
export function encodeCursor(cursor: AuditCursor): string {
  return Buffer.from(JSON.stringify({ t: cursor.occurredAt, i: cursor.id })).toString('base64url');
}

export function decodeCursor(value: string): AuditCursor {
  const invalid = () =>
    new ProblemException(400, ProblemCodes.validationFailed, 'One or more fields are not valid.', [
      { pointer: '/cursor', code: 'invalid_value' },
    ]);
  if (value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  const result = cursorSchema.safeParse(parsed);
  if (!result.success || !isRealUtcTimestamp(result.data.t)) {
    throw invalid();
  }
  return { occurredAt: result.data.t, id: result.data.i };
}
