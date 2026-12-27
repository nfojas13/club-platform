import { loginSchema, validateForm, type FormFieldCode } from '@club/ui-shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '../components/ui/button';
import { Checkbox, FormError, TextField } from '../components/ui/form';
import { useT } from '../i18n';
import { fieldText, signInFailureText } from './messages';
import type { AuthStore } from './store';

export function LoginForm({ auth }: { auth: AuthStore }) {
  const { t } = useT();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<string, FormFieldCode>>>({});
  const [failure, setFailure] = useState<{ error: unknown }>();
  const [busy, setBusy] = useState(false);
  // A ref, because a double click arrives before the button is disabled.
  const sending = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const field = (name: string) => form.current?.querySelector<HTMLInputElement>(`[name=${name}]`);

  useEffect(() => field('username')?.focus(), []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    setFailure(undefined);
    const result = validateForm(loginSchema, { username, password });
    setErrors(result.ok ? {} : result.errors);
    if (!result.ok) {
      field(Object.keys(result.errors)[0] ?? 'username')?.focus();
      return;
    }
    sending.current = true;
    setBusy(true);
    try {
      await auth.login(result.data);
    } catch (error) {
      setFailure({ error });
      setPassword('');
      field('password')?.focus();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    // "post" so that the password can never end up in an address, whatever happens to the script.
    <form
      ref={form}
      method="post"
      noValidate
      onSubmit={(event) => void submit(event)}
      className="flex flex-col gap-4 text-left"
    >
      <FormError>
        {failure
          ? signInFailureText(t, failure.error)
          : Object.keys(errors).length > 0 && t('errors:problem.validation_failed')}
      </FormError>
      <TextField
        label={t('auth:username')}
        name="username"
        autoComplete="username"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        required
        value={username}
        onChange={(event) => setUsername(event.target.value)}
        error={fieldText(t, errors.username)}
      />
      <TextField
        label={t('auth:password')}
        name="password"
        type={show ? 'text' : 'password'}
        autoComplete="current-password"
        required
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        error={fieldText(t, errors.password)}
      />
      <Checkbox label={t('auth:showPassword')} checked={show} onChange={setShow} />
      <Button type="submit" aria-disabled={busy}>
        {t(busy ? 'auth:signingIn' : 'auth:signIn')}
      </Button>
    </form>
  );
}
