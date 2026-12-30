import { createMemberSchema, validateForm } from '@club/ui-shared';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { NoPermissionState } from '../components/states';
import { Button } from '../components/ui/button';
import { Checkbox, FormError, TextField } from '../components/ui/form';
import { SelectField } from '../components/ui/select-field';
import { useT } from '../i18n';
import { Page } from '../pages/pages';
import { serverFields, useCommand, useSession } from '../shared/data';
import { useFieldText, useProblemText } from '../shared/parts';
import { memberKey, MEMBERS_KEY, useHomeBranches } from './data';

const FIELDS = ['displayName', 'username', 'temporaryPassword', 'homeBranchId', 'consent'] as const;

export function NewMember() {
  const { t } = useT();
  const { auth } = useSession();
  const branches = useHomeBranches();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const problem = useProblemText();
  const fieldMessage = useFieldText();
  const { busy, run } = useCommand(auth);
  const [values, setValues] = useState({
    displayName: '',
    username: '',
    temporaryPassword: '',
    homeBranchId: '',
    consent: false,
  });
  const [show, setShow] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [message, setMessage] = useState<string>();
  const form = useRef<HTMLFormElement>(null);
  // With one branch there is nothing to choose.
  const homeBranchId = values.homeBranchId || (branches.length === 1 ? branches[0]!.id : '');

  const focusFirst = (found: Partial<Record<string, string>>) => {
    const name = FIELDS.find((field) => found[field]);
    if (name) form.current?.querySelector<HTMLElement>(`[name=${name}]`)?.focus();
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    setMessage(undefined);
    const checked = validateForm(createMemberSchema, { ...values, homeBranchId });
    setErrors(checked.ok ? {} : checked.errors);
    if (!checked.ok) {
      setMessage(t('errors:problem.validation_failed'));
      return focusFirst(checked.errors);
    }
    // The schema has checked that it is ticked.
    const body = { ...checked.data, consent: true as const };
    const outcome = await run(JSON.stringify(body), (idempotencyKey) =>
      auth.client.request('post', '/customers', { body, idempotencyKey }),
    );
    if (!outcome) return;
    if (!outcome.ok) {
      const found = serverFields(outcome.error);
      setErrors(found);
      setMessage(problem(outcome.error, true));
      return focusFirst(found);
    }
    queryClient.setQueryData(memberKey(outcome.value.id), outcome.value);
    void queryClient.invalidateQueries({ queryKey: [...MEMBERS_KEY, 'list'] });
    await navigate(`/members/${outcome.value.id}`, { state: { created: true } });
  }

  const input = (name: 'displayName' | 'username' | 'temporaryPassword') => ({
    name,
    required: true,
    value: values[name],
    onChange: (event: { target: { value: string } }) =>
      setValues({ ...values, [name]: event.target.value }),
    error: fieldMessage(errors[name]),
  });

  return (
    <Page title={t('members:add')}>
      {branches.length === 0 ? (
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
            label={t('members:displayName')}
            autoComplete="off"
            {...input('displayName')}
          />
          <TextField
            label={t('members:username')}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            {...input('username')}
          />
          <TextField
            label={t('members:temporaryPassword')}
            type={show ? 'text' : 'password'}
            // Not the operator's own password: the browser must not put this over their saved one.
            autoComplete="new-password"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            hint={t('members:temporaryPasswordHint')}
            {...input('temporaryPassword')}
          />
          <Checkbox label={t('operators:showPassword')} checked={show} onChange={setShow} />
          <SelectField
            label={t('members:homeBranch')}
            name="homeBranchId"
            required
            value={homeBranchId}
            onChange={(event) => setValues({ ...values, homeBranchId: event.target.value })}
            error={fieldMessage(errors.homeBranchId)}
          >
            {branches.length > 1 && <option value="">{t('members:chooseBranch')}</option>}
            {branches.map((branch) => (
              <option key={branch.id} value={branch.id}>
                {branch.name}
              </option>
            ))}
          </SelectField>
          <Checkbox
            label={t('members:consent')}
            name="consent"
            checked={values.consent}
            onChange={(consent) => setValues({ ...values, consent })}
            error={fieldMessage(errors.consent)}
          />
          <Button type="submit" aria-disabled={busy}>
            {t(busy ? 'saving' : 'create')}
          </Button>
          <Link to="/members" className="inline-flex min-h-11 items-center underline">
            {t('cancel')}
          </Link>
        </form>
      )}
    </Page>
  );
}
