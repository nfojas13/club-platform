import { ApiError, NetworkError } from '@club/api-client';
import { fieldProblemMessageKey, problemMessageKey, waitTime } from '@club/ui-shared';
import type { useT } from '../i18n';

type T = ReturnType<typeof useT>['t'];

/** A failed request as a sentence. A 429 says how long to wait, if the server told. */
export function failureText(t: T, error: unknown): string {
  if (error instanceof NetworkError) return t('errors:network');
  if (!(error instanceof ApiError)) return t('errors:unknown');
  if (error.status === 429) {
    if (error.retryAfterSeconds === undefined) return t('errors:problem.rate_limited');
    const wait = waitTime(error.retryAfterSeconds);
    return wait.minutes > 0
      ? t('errors:rateLimitedMinutes', wait)
      : t('errors:rateLimitedSeconds', wait);
  }
  return t(error.code ? problemMessageKey(error.code) : 'errors:unknown');
}

/** For sign-in only, where a 429 means that too many attempts to sign in have failed. */
export function signInFailureText(t: T, error: unknown): string {
  if (!(error instanceof ApiError) || error.status !== 429) return failureText(t, error);
  if (error.retryAfterSeconds === undefined) return t('auth:lockedOut');
  const wait = waitTime(error.retryAfterSeconds);
  return wait.minutes > 0 ? t('auth:lockedOutMinutes', wait) : t('auth:lockedOutSeconds', wait);
}

export function fieldText(t: T, code: string | undefined): string | undefined {
  if (code === undefined) return undefined;
  if (code === 'password_mismatch') return t('auth:passwordMismatch');
  if (code === 'forbidden_characters') return t('errors:nameCharacters');
  return t(fieldProblemMessageKey(code));
}
