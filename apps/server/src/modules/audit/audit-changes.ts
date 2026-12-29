import type { AuditActionDefinition, AuditFieldSpec } from './audit-actions.js';
import { AuditRecordError } from './audit-errors.js';
import { UUID_PATTERN } from './audit-patterns.js';
import { WITHHELD, auditChangesAcceptable } from './audit-rules.js';
import { containsSecret } from './audit-text.js';

/** One recorded field: the value before and after. Either may be absent (a creation has no old). */
export interface FieldChange {
  readonly old?: unknown;
  readonly new?: unknown;
}

export const MAX_CHANGES_BYTES = 16_384;
const hasOwn = (object: object, key: string): boolean => Object.hasOwn(object, key);

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** No NUL, no lone surrogate: PostgreSQL's jsonb and text refuse them. */
export function isStorableText(value: string): boolean {
  return !LONE_SURROGATE.test(value) && !value.includes('\u0000');
}

function checkValue(field: string, spec: AuditFieldSpec, value: unknown): unknown {
  if (value === null) return null;
  const bad = () => new AuditRecordError('invalid_field_value', field);
  switch (spec.type) {
    case 'boolean':
      if (typeof value !== 'boolean') throw bad();
      return value;
    case 'integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw bad();
      return value;
    case 'decimal':
      if (typeof value !== 'number' || !Number.isFinite(value)) throw bad();
      return value;
    case 'uuid':
      if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw bad();
      return value;
    case 'uuids':
      if (
        !Array.isArray(value) ||
        !value.every((v) => typeof v === 'string' && UUID_PATTERN.test(v))
      )
        throw bad();
      return [...(value as string[])];
    case 'enum':
      if (typeof value !== 'string' || !spec.values.includes(value)) throw bad();
      return value;
    case 'timestamp': {
      const time =
        value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
      if (time === null || Number.isNaN(time.getTime())) throw bad();
      return time.toISOString();
    }
    case 'string': {
      if (typeof value !== 'string' || !isStorableText(value)) throw bad();
      if (value.length > spec.maxLength) throw new AuditRecordError('value_too_long', field);
      // A real name or note can look like a secret ("Bearer Bob"). The business change must not
      // fail for that, and the log must not keep it: the fact of the change stays, the text goes.
      return containsSecret(value) ? WITHHELD : value;
    }
  }
}

export interface BuiltChanges {
  readonly changes: Record<string, unknown>;
  /** How many of the supplied fields were not on the allow-list. Their names are never kept. */
  readonly dropped: number;
}

/**
 * Builds the `changes` document from the allow-list, never from the input: the loop walks the
 * fields the action lists and picks those out of `input`. A field that is not listed (a password
 * in a request body, a column added later) is dropped. The output is checked once more against
 * the database's rule, so that the CHECK constraint is never the first to notice.
 */
export function buildChanges(
  definition: AuditActionDefinition,
  input: Readonly<Record<string, unknown>> | undefined,
): BuiltChanges {
  if (input === undefined) return { changes: {}, dropped: 0 };
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new AuditRecordError('invalid_changes');
  }
  const changes: Record<string, unknown> = {};
  let kept = 0;
  for (const [field, spec] of Object.entries(definition.fields)) {
    if (!hasOwn(input, field)) continue;
    const change = input[field];
    if (typeof change !== 'object' || change === null || Array.isArray(change)) {
      throw new AuditRecordError('invalid_field_value', field);
    }
    const hasOld = hasOwn(change, 'old') && (change as FieldChange).old !== undefined;
    const hasNew = hasOwn(change, 'new') && (change as FieldChange).new !== undefined;
    if (!hasOld && !hasNew) throw new AuditRecordError('invalid_field_value', field);
    const recorded: Record<string, unknown> = {};
    if (hasOld) recorded.old = checkValue(field, spec, (change as FieldChange).old);
    if (hasNew) recorded.new = checkValue(field, spec, (change as FieldChange).new);
    // Both sides withheld: say whether the value changed, which the placeholder alone cannot show.
    if (recorded.old === WITHHELD && recorded.new === WITHHELD) {
      recorded.changed = (change as FieldChange).old !== (change as FieldChange).new;
    }
    changes[field] = recorded;
    kept++;
  }
  if (Buffer.byteLength(JSON.stringify(changes), 'utf8') > MAX_CHANGES_BYTES) {
    throw new AuditRecordError('changes_too_large');
  }
  if (!auditChangesAcceptable(changes)) throw new AuditRecordError('changes_rejected');
  return { changes, dropped: Object.keys(input).length - kept };
}
