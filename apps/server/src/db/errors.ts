/**
 * Errors of the data layer. Every message is a fixed text that names no SQL, parameter or
 * connection detail, so it may be shown in a log or on a terminal as it is.
 */

export class MigrationError extends Error {
  constructor(
    readonly code:
      | 'files_invalid'
      | 'state_invalid'
      | 'checksum_mismatch'
      | 'database_ahead'
      | 'lock_timeout'
      | 'role_unsafe'
      | 'failed',
    message: string,
  ) {
    super(message);
    this.name = 'MigrationError';
  }
}

/** The process must not start serving. `code` is stable; the message is fixed text. */
export class DatabaseStartupError extends Error {
  constructor(
    readonly code:
      | 'unreachable'
      | 'role_unsafe'
      | 'migrations_table_missing'
      | 'migrations_unapplied'
      | 'migrations_checksum_mismatch'
      | 'migrations_database_ahead'
      | 'migrations_invalid'
      | 'append_only_unprotected'
      | 'security_guards_unprotected',
    message: string,
  ) {
    super(message);
    this.name = 'DatabaseStartupError';
  }
}

/** A transaction met a deadlock or serialization failure on every allowed attempt. */
export class TransactionConflictError extends Error {
  constructor(
    readonly sqlState: string,
    readonly attempts: number,
  ) {
    // The original error is not attached: it can carry SQL text and row values.
    super(`Database transaction failed after ${attempts} attempts because of conflicts`);
    this.name = 'TransactionConflictError';
  }
}

/**
 * A statement failed. Drizzle's own error repeats the SQL text and every parameter in its message,
 * which can hold personal data, so repositories get this error instead: the SQLSTATE and the names
 * of the constraint and table (schema names, not data), and nothing else. `code` is the SQLSTATE,
 * for example '23505' for a unique violation.
 */
export class DatabaseQueryError extends Error {
  constructor(
    readonly code: string,
    readonly constraint?: string,
    readonly table?: string,
  ) {
    super(`Database query failed (SQLSTATE ${code})`);
    this.name = 'DatabaseQueryError';
  }
}

/** The work caught a database error and went on, so PostgreSQL rolled the transaction back. */
export class TransactionAbortedError extends Error {
  constructor() {
    super(
      'Database transaction was rolled back because a statement failed and the error was ignored',
    );
    this.name = 'TransactionAbortedError';
  }
}

/**
 * A service marked the transaction as failed (see `poisonTransaction`) and then returned normally,
 * for example because it caught the error. Nothing is committed.
 */
export class TransactionPoisonedError extends Error {
  constructor() {
    super('Database transaction was rolled back because the work marked it as failed');
    this.name = 'TransactionPoisonedError';
  }
}
