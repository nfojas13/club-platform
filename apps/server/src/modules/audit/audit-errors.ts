/**
 * Why an audit entry was refused before the INSERT. Fixed codes only: the message never holds a
 * value, because a value may be the very secret the entry must not keep. `field` is a name from
 * the allow-list, which is safe to show.
 */
export type AuditRecordErrorCode =
  | 'unknown_action'
  | 'entity_type_mismatch'
  | 'invalid_actor'
  | 'invalid_app'
  | 'invalid_id'
  | 'invalid_reason'
  | 'reason_not_allowed'
  | 'invalid_context'
  | 'invalid_transaction'
  | 'invalid_changes'
  | 'invalid_field_value'
  | 'value_too_long'
  | 'changes_too_large'
  | 'changes_rejected';

export class AuditRecordError extends Error {
  constructor(
    readonly code: AuditRecordErrorCode,
    readonly field?: string,
  ) {
    super(
      field === undefined
        ? `audit entry refused: ${code}`
        : `audit entry refused: ${code} (${field})`,
    );
    this.name = 'AuditRecordError';
  }
}

/** A bad allow-list, found when the action is defined (at start-up), never while serving. */
export class AuditDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuditDefinitionError';
  }
}
