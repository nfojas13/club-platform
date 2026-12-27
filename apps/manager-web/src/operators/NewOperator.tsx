import { createOperatorSchema, validateForm } from '@club/ui-shared';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { NoPermissionState } from '../components/states';
import { Button } from '../components/ui/button';
import { Checkbox, FormError, TextField } from '../components/ui/form';
import { useT } from '../i18n';
import { Page } from '../pages/pages';
import { detailKey, OPERATORS_KEY, serverFields, useCommand, useSession } from '../shared/data';
import { useFieldText, useProblemText } from '../shared/parts';

const FIELDS = ['displayName', 'username', 'temporaryPassword'] as const;

export function NewOperator() {
  const { t } = useT();
  const { auth, canManage } = useSession();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const problem = useProblemText();
  const fieldMessage = useFieldText();
  const { busy, run } = useCommand(auth);
  const [values, setValues] = useState({ displayName: '', username: '', temporaryPassword: '' });
  const [show, setShow] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [message, setMessage] = useState<string>();
  const form = useRef<HTMLFormElement>(null);

  const focusFirst = (found: Partial<Record<string, string>>) => {
    const name = FIELDS.find((field) => found[field]);
    if (name) form.current?.querySelector<HTMLInputElement>(`[name=${name}]`)?.focus();
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    setMessage(undefined);
    const checked = validateForm(createOperatorSchema, values);
    setErrors(checked.ok ? {} : checked.errors);
    if (!checked.ok) return focusFirst(checked.errors);
    const body = checked.data;
    const outcome = await run(JSON.stringify(body), (idempotencyKey) =>
      auth.client.request('post', '/operators', { body, idempotencyKey }),
    );
    if (!outcome) return;
    if (!outcome.ok) {
      const found = serverFields(outcome.error);
      setErrors(found);
      setMessage(problem(outcome.error, true));
      return focusFirst(found);
    }
    queryClient.setQueryData(detailKey(outcome.value.id), outcome.value);
    void queryClient.invalidateQueries({ queryKey: [...OPERATORS_KEY, 'list'] });
    await navigate(`/operators/${outcome.value.id}`, { state: { created: true } });
  }

  const input = (name: (typeof FIELDS)[number]) => ({
    name,
    required: true,
    value: values[name],
    onChange: (event: { target: { value: string } }) =>
      setValues({ ...values, [name]: event.target.value }),
    error: fieldMessage(errors[name]),
  });

  return (
    <Page title={t('operators:add')}>
      {!canManage ? (
        <NoPermissionState />
      ) : (
        <form
          ref={form}
          method="post"
          noValidate
          onSubmit={(event) => void submit(event)}
          className="mt-4 flex max-w-sm flex-col gap-4"
        >
          <FormError>{message}</FormError>
          <TextField
            label={t('operators:displayName')}
            autoComplete="off"
            {...input('displayName')}
          />
          <TextField
            label={t('operators:username')}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            {...input('username')}
          />
          <TextField
            label={t('operators:temporaryPassword')}
            type={show ? 'text' : 'password'}
            autoComplete="new-password"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            hint={t('operators:temporaryPasswordHint')}
            {...input('temporaryPassword')}
          />
          <Checkbox label={t('operators:showPassword')} checked={show} onChange={setShow} />
          <Button type="submit" aria-disabled={busy}>
            {t(busy ? 'saving' : 'create')}
          </Button>
          <Link to="/operators" className="inline-flex min-h-11 items-center underline">
            {t('cancel')}
          </Link>
        </form>
      )}
    </Page>
  );
}
