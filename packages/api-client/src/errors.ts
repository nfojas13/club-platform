// None of these carries a request, a header or a token, so they are safe to log.
import type { Problem, ProblemCode } from '@club/contracts';

/** The server answered with an error. Translate `code`; do not show `message` to people. */
export class ApiError extends Error {
  override readonly name = 'ApiError';

  constructor(
    readonly status: number,
    readonly problem?: Problem,
    /** From the `Retry-After` header, for 429 and 409. */
    readonly retryAfterSeconds?: number,
  ) {
    super(`HTTP ${status}${problem === undefined ? '' : ` ${problem.code}`}`);
  }

  get code(): ProblemCode | undefined {
    return this.problem?.code;
  }
}

/**
 * No usable answer. For anything but a GET the outcome is UNKNOWN: the server may have done it.
 * Repeat a command only with the same idempotency key.
 */
export class NetworkError extends Error {
  override readonly name = 'NetworkError';

  constructor(readonly reason: 'offline' | 'timeout' | 'aborted' | 'bad_response') {
    super(`Network request failed: ${reason}`);
  }
}

/** There is no session, or it is not the one the call was made under. Do not repeat the call. */
export class SignedOutError extends Error {
  override readonly name = 'SignedOutError';

  constructor() {
    super('The session ended or changed');
  }
}

/** The app's token store failed. The session is still there; try again. */
export class StorageError extends Error {
  override readonly name = 'StorageError';

  constructor() {
    super('The token store failed');
  }
}

/**
 * Sign-out could not be confirmed: this app has dropped the session, but it may still be active on
 * the server. Tell the operator to end it from their list of sessions, or ask an administrator.
 */
export class SignOutUnconfirmedError extends Error {
  override readonly name = 'SignOutUnconfirmedError';

  constructor() {
    super('The server session may still be active');
  }
}
