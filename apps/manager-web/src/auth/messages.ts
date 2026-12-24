import { ApiError, NetworkError } from '@club/api-client';
import { fieldProblemMessageKey, problemMessageKey, waitTime } from '@club/ui-shared';
import type { useT } from '../i18n';

type T = ReturnType<typeof useT>['t'];

/** A failed request as a sentence. A 429 says how long to wait, as the server told. */
export function failureText(t: T, error: unknown): string {
  if (error instanceof NetworkError) return t('errors:network');
  if (!(error instanceof ApiError)) return t('errors:unknown');
  if (error.status === 429) {
    if (error.retryAfterSeconds === undefined) return t('auth:lockedOut');
    const wait = waitTime(error.retryAfterSeconds);
    return wait.minutes > 0 ? t('auth:lockedOutMinutes', wait) : t('auth:lockedOutSeconds', wait);
  }
  return t(error.code ? problemMessageKey(error.code) : 'errors:unknown');
}

export function fieldText(t: T, code: string | undefined): string | undefined {
  if (code === undefined) return undefined;
  if (code === 'password_mismatch') return t('auth:passwordMismatch');
  return t(fieldProblemMessageKey(code));
}
