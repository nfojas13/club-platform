import {
  mayPutInSet,
  permissionLock,
  permissionSetNameSchema,
  validateForm,
} from '@club/ui-shared';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { ErrorState, LoadingState, NoPermissionState } from '../components/states';
import { Button } from '../components/ui/button';
import { FormError, TextField } from '../components/ui/form';
import { useT } from '../i18n';
import {
  serverFields,
  hasCode,
  SETS_KEY,
  useCommand,
  usePermissionSets,
  useSession,
  type PermissionSet,
} from '../shared/data';
import { useFieldText, useProblemText } from '../shared/parts';
import { Page } from '../pages/pages';
import { useCatalogue, useMayManage, useTracked, type PermissionDefinition } from './data';
import { KeyList, LOCK_TEXT, PermissionChecklist } from './parts';

export function NewPermissionSet() {
  const [params] = useSearchParams();
  const copy = params.get('copy');
  // Another source gets a fresh form.
  return <Loader key={copy ?? ''} copy={copy} />;
}

function Loader({ copy }: { copy: string | null }) {
  const { t } = useT();
  const mayManage = useMayManage();
  const catalogue = useCatalogue();
  const sets = usePermissionSets();
  // A copy is made from what the server says now, not from a cached set that is still being asked
  // for again. Once the form is there, later refetches leave it alone.
  const [ready, setReady] = useState<{ source: PermissionSet | undefined }>();
  const fresh = [sets, catalogue].every(
    (query) => query.isFetchedAfterMount && !query.isFetching && !query.isError,
  );
  if (copy !== null && !ready && fresh) {
    setReady({ source: sets.data?.find((set) => set.id === copy) });
  }
  const failure = (copy === null ? [catalogue] : [catalogue, sets]).find(
    (query) => query.isError && !query.isFetching,
  );
  const waiting = copy === null ? !catalogue.data : !ready;

  return (
    <Page title={t(copy === null ? 'permissionSets:add' : 'permissionSets:duplicate')}>
      {!mayManage ? (
        <NoPermissionState />
      ) : waiting && failure ? (
        <ErrorState error={failure.error} onRetry={() => void failure.refetch()} />
      ) : waiting || !catalogue.data ? (
        <LoadingState />
      ) : (
        <>
          {copy !== null && !ready?.source && (
            <p className="mt-4 text-sm font-medium">{t('permissionSets:copyGone')}</p>
          )}
          <NewForm definitions={catalogue.data} source={ready?.source} />
        </>
      )}
    </Page>
  );
}

function NewForm({
  definitions,
  source,
}: {
  definitions: PermissionDefinition[];
  source: PermissionSet | undefined;
}) {
  const { t } = useT();
  const { auth, me } = useSession();
  const queryClient = useQueryClient();
  const tracked = useTracked();
  const navigate = useNavigate();
  const problem = useProblemText();
  const fieldMessage = useFieldText();
  const { busy, run } = useCommand(auth);
  const [name, setName] = useState(() =>
    source
      ? [...t('permissionSets:copyName', { name: source.name })].slice(0, 100).join('').trim()
      : '',
  );
  const definition = (key: string) => definitions.find((other) => other.key === key);
  const mayPut = (key: string) => mayPutInSet(me.permissions, key, definition(key));
  // Fixed at opening: what is copied, and what cannot be.
  const [start] = useState(() => {
    // Keys the server has since retired are not copied.
    const keys = (source?.permissions ?? []).filter((key) =>
      definitions.some((other) => other.key === key),
    );
    return {
      held: keys.filter(mayPut),
      leftOut: keys.filter((key) => !mayPut(key)),
    };
  });
  const [keys, setKeys] = useState<readonly string[]>(start.held);
  const [code, setCode] = useState<string>();
  const [message, setMessage] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  // What the operator may no longer give is not sent.
  const chosen = keys.filter(mayPut);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setMessage(undefined);
    const checked = validateForm(permissionSetNameSchema, { name });
    setCode(checked.ok ? undefined : checked.errors.name);
    if (!checked.ok) return input.current?.focus();
    const body = { name: checked.data.name, permissions: [...chosen].sort() };
    const outcome = await run(JSON.stringify(body), (idempotencyKey) =>
      tracked(
        () => auth.client.request('post', '/permission-sets', { body, idempotencyKey }),
        async (created) => {
          await queryClient.cancelQueries({ queryKey: SETS_KEY });
          queryClient.setQueryData<PermissionSet[]>(
            SETS_KEY,
            (old) => old && [...old.filter((set) => set.id !== created.id), created],
          );
          void queryClient.invalidateQueries({ queryKey: SETS_KEY });
        },
      ),
    );
    if (!outcome) return;
    if (!outcome.ok) {
      const field = hasCode(outcome.error, 'permission_set_name_taken')
        ? 'permission_set_name_taken'
        : serverFields(outcome.error).name;
      setCode(field);
      setMessage(
        Object.keys(serverFields(outcome.error)).some((other) => other.startsWith('permissions'))
          ? t('permissionSets:permissionRefused')
          : problem(outcome.error, true),
      );
      if (field) input.current?.focus();
      return;
    }
    await navigate(`/permission-sets/${outcome.value.id}`, { state: { created: true } });
  }

  return (
    <form
      method="post"
      noValidate
      onSubmit={(event) => void submit(event)}
      className="mt-4 flex max-w-3xl flex-col gap-4"
    >
      <div className="max-w-sm">
        <TextField
          ref={input}
          label={t('permissionSets:name')}
          autoComplete="off"
          required
          readOnly={busy}
          value={name}
          onChange={(event) => setName(event.target.value)}
          error={
            code === 'permission_set_name_taken'
              ? t('errors:problem.permission_set_name_taken')
              : fieldMessage(code)
          }
        />
      </div>
      <KeyList title={t('permissionSets:leftOut')} keys={start.leftOut} />
      <h2 className="text-lg font-semibold">{t('permissionSets:permissions')}</h2>
      <p className="text-sm">{t('permissionSets:manageNeedsView')}</p>
      <PermissionChecklist
        definitions={definitions}
        keys={chosen}
        busy={busy}
        lock={(key) => {
          const lock = permissionLock(me.permissions, key, false, definition(key));
          return lock && t(LOCK_TEXT[lock]);
        }}
        onToggle={(key, wanted) =>
          setKeys(
            wanted
              ? [...chosen.filter((other) => other !== key), key]
              : chosen.filter((other) => other !== key),
          )
        }
      />
      <FormError>{message ?? (code && t('errors:problem.validation_failed'))}</FormError>
      <div className="flex flex-wrap items-center gap-4">
        <Button type="submit" aria-disabled={busy}>
          {t(busy ? 'saving' : 'create')}
        </Button>
        <Link to="/permission-sets" className="inline-flex min-h-11 items-center underline">
          {t('cancel')}
        </Link>
      </div>
    </form>
  );
}
