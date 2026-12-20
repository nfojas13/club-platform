export type DomainErrorCode =
  | 'not_safe_integer'
  | 'invalid_money'
  | 'invalid_currency'
  | 'currency_mismatch'
  | 'invalid_denominator'
  | 'invalid_weights'
  | 'invalid_instant'
  | 'invalid_time_zone';

/** `code` is stable and is what the UI translates. `message` is for developers and logs only. */
export class DomainError extends Error {
  override readonly name = 'DomainError';

  constructor(
    readonly code: DomainErrorCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}
