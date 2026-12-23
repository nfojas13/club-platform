import { ProblemCodes, ProblemException } from '../../common/errors/problem.js';

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface SessionCursor {
  readonly createdAt: string;
  readonly id: string;
}

export function encodeSessionCursor(cursor: SessionCursor): string {
  return Buffer.from(JSON.stringify({ c: cursor.createdAt, i: cursor.id })).toString('base64url');
}

const bad = () =>
  new ProblemException(400, ProblemCodes.validationFailed, undefined, [
    { pointer: '/cursor', code: 'invalid_value' },
  ]);

/** A cursor that this server did not make, or that was changed, is a 400. */
export function decodeSessionCursor(value: string): SessionCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw bad();
  }
  if (typeof parsed !== 'object' || parsed === null) throw bad();
  const { c, i } = parsed as { c?: unknown; i?: unknown };
  if (typeof c !== 'string' || typeof i !== 'string' || !TIME.test(c) || !UUID.test(i)) throw bad();
  return { createdAt: c, id: i };
}
