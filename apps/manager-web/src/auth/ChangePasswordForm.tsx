import { ApiError } from '@club/api-client';
import { changePasswordSchema, validateForm } from '@club/ui-shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '../components/ui/button';
import { Checkbox, FormError, TextField } from '../components/ui/form';
import { useT } from '../i18n';
import { failureText, fieldText } from './messages';
import type { AuthStore, PasswordResult } from './store';

const EMPTY = { currentPassword: '', newPassword: '', confirmPassword: '' };
const FIELDS = [
  ['currentPassword', 'auth:currentPassword', 'current-password'],
  ['newPassword', 'auth:newPassword', 'new-password'],
  ['confirmPassword', 'auth:confirmNewPassword', 'new-password'],
] as const;

/** The server's own field errors, by the form's names. */
function serverFields(error: unknown): Partial<Record<string, string>> {
  if (!(error instanceof ApiError)) return {};
  return Object.fromEntries(
    (error.problem?.errors ?? []).map((entry) => [entry.pointer.slice(1), entry.code]),
  );
}

/** The server has judged the request: repeating its key would serve nothing. */
const isDefinite = (error: unknown) =>
  error instanceof ApiError &&
  (error.status === 422 || error.code === 'current_password_incorrect');

export function ChangePasswordForm({ auth }: { auth: AuthStore }) {
  const { t } = useT();
  const [values, setValues] = useState(EMPTY);
  const [show, setShow] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [result, setResult] = useState<PasswordResult>();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  // The request without a definite answer, if any. Only sending exactly that again repeats its key.
  const unanswered = useRef<{ key: string; currentPassword: string; newPassword: string }>(
    undefined,
  );

  const focus = (name: string) =>
    form.current?.querySelector<HTMLInputElement>(`[name=${name}]`)?.focus();

  // After the field's error is on the page, so that it is read with the field.
  useEffect(() => {
    if (result?.kind !== 'refused') return;
    const { error } = result;
    const rejected =
      error instanceof ApiError && error.code === 'current_password_incorrect'
        ? 'currentPassword'
        : FIELDS.find(([name]) => serverFields(error)[name])?.[0];
    if (rejected) focus(rejected);
  }, [result]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    setResult(undefined);
    const checked = validateForm(changePasswordSchema, values);
    setErrors(checked.ok ? {} : checked.errors);
    if (!checked.ok) {
      focus(FIELDS.find(([name]) => checked.errors[name])?.[0] ?? 'currentPassword');
      return;
    }
    sending.current = true;
    setBusy(true);
    const { currentPassword, newPassword } = checked.data;
    const last = unanswered.current;
    const key =
      last?.currentPassword === currentPassword && last.newPassword === newPassword
        ? last.key
        : auth.client.newIdempotencyKey();
    const answer = await auth.changePassword(checked.data, key);
    sending.current = false;
    setBusy(false);
    if (answer.kind === 'stale') return;
    setResult(answer);
    // A 429 and the like say nothing about an earlier attempt, so its key is kept.
    if (answer.kind === 'changed' || (answer.kind === 'refused' && isDefinite(answer.error))) {
      unanswered.current = undefined;
    } else if (answer.kind === 'unknown') {
      unanswered.current = { key, currentPassword, newPassword };
    } else {
      unanswered.current ??= { key, currentPassword, newPassword };
    }
    if (answer.kind === 'changed') setValues(EMPTY);
    if (answer.kind === 'refused') setErrors(serverFields(answer.error));
  }

  function message() {
    if (result?.kind === 'unknown') return t('auth:passwordOutcomeUnknown');
    if (result?.kind === 'refused') {
      const { error, afterUnknown } = result;
      if (error instanceof ApiError && error.code === 'current_password_incorrect') {
        return t(afterUnknown ? 'auth:passwordRefusedAfterUnknown' : 'auth:currentPasswordWrong');
      }
      return failureText(t, error);
    }
    return Object.keys(errors).length > 0 && t('errors:problem.validation_failed');
  }

  return (
    <form
      ref={form}
      method="post"
      noValidate
      onSubmit={(event) => void submit(event)}
      className="flex flex-col gap-4 text-left"
    >
      <FormError>{message()}</FormError>
      {FIELDS.map(([name, label, autoComplete]) => (
        <TextField
          key={name}
          label={t(label)}
          name={name}
          type={show ? 'text' : 'password'}
          autoComplete={autoComplete}
          required
          hint={name === 'newPassword' ? t('auth:passwordHint') : undefined}
          value={values[name]}
          onChange={(event) => setValues({ ...values, [name]: event.target.value })}
          error={fieldText(t, errors[name])}
        />
      ))}
      <Checkbox label={t('auth:showPassword')} checked={show} onChange={setShow} />
      <Button type="submit" aria-disabled={busy}>
        {t(busy ? 'auth:changingPassword' : 'auth:changePassword')}
      </Button>
    </form>
  );
}
