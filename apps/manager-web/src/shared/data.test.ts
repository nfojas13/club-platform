import { ApiError } from '@club/api-client';
import { resources, type Language } from '@club/ui-shared';
import { describe, expect, it } from 'vitest';
import { failureText, signInFailureText } from '../auth/messages';
import { createI18n } from '../i18n';
import { problemText } from './data';

function textFor(language: Language, status: number, code: string, retryAfterSeconds?: number) {
  // getFixedT is typed for one namespace list and useT for another; at run time it is the same `t`.
  const t = createI18n(language).getFixedT(language) as unknown as Parameters<
    typeof failureText
  >[0];
  const error = new ApiError(
    status,
    { type: 'about:blank', title: code, status, code },
    retryAfterSeconds,
  );
  return {
    screen: problemText(t, error, (other) => failureText(t, other)),
    signIn: signInFailureText(t, error),
  };
}

describe.each(['en', 'fil'] as const)('failed requests in %s', (language) => {
  const { errors, auth } = resources[language];
  const filled = (text: string, minutes: number, seconds: number) =>
    text.replace('{{minutes}}', String(minutes)).replace('{{seconds}}', String(seconds));

  it('words a 429 as failed attempts for sign-in only', () => {
    expect(textFor(language, 429, 'rate_limited')).toEqual({
      screen: errors.problem.rate_limited,
      signIn: auth.lockedOut,
    });
    expect(textFor(language, 429, 'rate_limited', 30)).toEqual({
      screen: filled(errors.rateLimitedSeconds, 0, 30),
      signIn: filled(auth.lockedOutSeconds, 0, 30),
    });
    expect(textFor(language, 429, 'rate_limited', 90)).toEqual({
      screen: filled(errors.rateLimitedMinutes, 1, 30),
      signIn: filled(auth.lockedOutMinutes, 1, 30),
    });
  });

  it.each([
    'operator_already_disabled',
    'operator_not_disabled',
    'operation_in_progress',
    'idempotency_request_in_progress',
    'branch_already_archived',
  ] as const)('explains %s with the shared string', (code) => {
    expect(textFor(language, 409, code).screen).toBe(errors.problem[code]);
  });
});
