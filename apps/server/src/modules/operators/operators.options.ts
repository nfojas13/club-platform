export const OPERATORS_OPTIONS = Symbol('OPERATORS_OPTIONS');

export interface OperatorsOptions {
  /** How long a temporary password stays usable (ADR 0017: 72 hours by default). */
  readonly temporaryPasswordHours: number;
}

export const DEFAULT_TEMPORARY_PASSWORD_HOURS = 72;
