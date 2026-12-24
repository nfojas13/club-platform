import { createBranchSchema, validateForm } from '@club/ui-shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { NoPermissionState } from '../components/states';
import { Button } from '../components/ui/button';
import { FormError, TextField } from '../components/ui/form';
import { useT } from '../i18n';
import {
  hasCode,
  serverFields,
  useCommand,
  useSession,
  type Branch,
  BRANCHES_KEY,
} from '../operators/data';
import { useFieldText, useProblemText } from '../operators/parts';
import { Page } from '../pages/pages';
import { useTracked } from '../permissionSets/data';
import { useMayManageBranches } from './data';

export function NewBranch() {
  const { t } = useT();
  const mayCreate = useMayManageBranches();
  return (
    <Page title={t('organization:addBranch')}>
      {mayCreate ? <NewForm /> : <NoPermissionState />}
    </Page>
  );
}

type Errors = Partial<Record<'code' | 'name', string>>;

function NewForm() {
  const { t } = useT();
  const { auth } = useSession();
  const queryClient = useQueryClient();
  const tracked = useTracked(BRANCHES_KEY);
  const navigate = useNavigate();
  const problem = useProblemText();
  const fieldMessage = useFieldText();
  const { busy, run } = useCommand(auth);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [message, setMessage] = useState<string>();
  const codeInput = useRef<HTMLInputElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (errors.code) codeInput.current?.focus();
    else if (errors.name) nameInput.current?.focus();
  }, [errors]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setMessage(undefined);
    const checked = validateForm(createBranchSchema, { code, name });
    setErrors(checked.ok ? {} : checked.errors);
    if (!checked.ok) return;
    const body = checked.data;
    const outcome = await run(JSON.stringify(body), (idempotencyKey) =>
      tracked(
        () => auth.client.request('post', '/branches', { body, idempotencyKey }),
        async (created) => {
          await queryClient.cancelQueries({ queryKey: BRANCHES_KEY });
          queryClient.setQueryData<Branch[]>(
            BRANCHES_KEY,
            (old) => old && [...old.filter((branch) => branch.id !== created.id), created],
          );
          void queryClient.invalidateQueries({ queryKey: BRANCHES_KEY });
        },
      ),
    );
    if (!outcome) return;
    if (!outcome.ok) {
      setErrors(
        hasCode(outcome.error, 'branch_code_taken')
          ? { code: 'branch_code_taken' }
          : serverFields(outcome.error),
      );
      setMessage(problem(outcome.error, true));
      return;
    }
    await navigate(`/branches/${outcome.value.id}`, { state: { created: true } });
  }

  return (
    <form
      method="post"
      noValidate
      onSubmit={(event) => void submit(event)}
      className="mt-4 flex max-w-sm flex-col gap-4"
    >
      <TextField
        ref={codeInput}
        label={t('organization:branchCode')}
        hint={t('organization:branchCodeHint')}
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        required
        readOnly={busy}
        value={code}
        onChange={(event) => setCode(event.target.value.toUpperCase())}
        error={
          errors.code === 'branch_code_taken'
            ? t('errors:problem.branch_code_taken')
            : fieldMessage(errors.code)
        }
      />
      <TextField
        ref={nameInput}
        label={t('name')}
        autoComplete="off"
        required
        readOnly={busy}
        value={name}
        onChange={(event) => setName(event.target.value)}
        error={fieldMessage(errors.name)}
      />
      <FormError>
        {message ?? (Object.keys(errors).length > 0 && t('errors:problem.validation_failed'))}
      </FormError>
      <div className="flex flex-wrap items-center gap-4">
        <Button type="submit" aria-disabled={busy}>
          {t(busy ? 'saving' : 'create')}
        </Button>
        <Link to="/branches" className="inline-flex min-h-11 items-center underline">
          {t('cancel')}
        </Link>
      </div>
    </form>
  );
}
