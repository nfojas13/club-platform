import { z } from 'zod';
import { ProblemException } from '../../common/errors/problem.js';
import { UUID_PATTERN } from './validation.js';

const bad = (): ProblemException =>
  new ProblemException(400, 'validation_failed', 'One or more fields are not valid.', [
    { pointer: '/cursor', code: 'invalid_format' },
  ]);

/** An opaque position. It names a place, never a permission: every filter and check applies again. */
export function encodeCursor(value: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function decodeCursor<S extends z.ZodType>(text: string, schema: S): z.output<S> {
  try {
    const parsed = schema.safeParse(JSON.parse(Buffer.from(text, 'base64url').toString('utf8')));
    if (parsed.success) return parsed.data;
  } catch {
    // falls through to the same error
  }
  throw bad();
}

export const idCursor = z.strictObject({ i: z.string().regex(UUID_PATTERN) });
export const sessionCursor = z.strictObject({
  t: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
  i: z.string().regex(UUID_PATTERN),
});
export const offsetCursor = z.strictObject({ o: z.number().int().min(0).max(100_000) });
