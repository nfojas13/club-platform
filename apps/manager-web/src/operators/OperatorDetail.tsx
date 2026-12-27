import {
  renameOperatorSchema,
  resetPasswordSchema,
  statusReasonSchema,
  validateForm,
} from '@club/ui-shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { FormError, TextField } from '../components/ui/form';
import { useT } from '../i18n';
import { Page } from '../pages/pages';
import { AccessEditor } from './AccessEditor';
import {
  detailKey,
  hasCode,
  isForbidden,
  outcomeUnknown,
  OPERATORS_KEY,
  serverFields,
  useCommand,
  useSession,
  type Operator,
} from '../shared/data';
import {
  ActionDialog,
  NoticeRegion,
  Section,
  StaleNotice,
  useFieldText,
  useProblemText,
  useTime,
  type Notice,
  type Report,
} from '../shared/parts';

export interface RecordProps {
  operator: Operator;
  /** The latest record from the server, or undefined if it could not be had. */
  reload: () => Promise<Operator | undefined>;
  /** Puts an answer of a change on the screen and drops what it made old. */
  accept: (operator?: Operator) => Promise<void>;
  report: Report;
}

export function OperatorDetail() {
  const { operatorId = '' } = useParams();
  // A new operator in the address gets fresh forms.
  return <Detail key={operatorId} id={operatorId} />;
}

function Detail({ id }: { id: string }) {
  const { t } = useT();
  const { auth } = useSession();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const [notice, setNotice] = useState<Notice | undefined>(() =>
    (location.state as { created?: boolean } | null)?.created
      ? { text: t('operators:created') }
      : undefined,
  );
  // The "added" message has been read: a reload or going back must not show it again.
  useEffect(() => {
    if (location.state) void navigate(location.pathname, { replace: true, state: null });
  }, [location, navigate]);
  const query = useQuery({
    queryKey: detailKey(id),
    queryFn: () =>
      auth.client.request('get', '/operators/{operatorId}', { path: { operatorId: id } }),
  });
  const operator = query.data;

  const reload = async () => {
    const answer = await query.refetch();
    return answer.isError ? undefined : answer.data;
  };
  const accept = async (changed?: Operator) => {
    // An older answer still on its way must not replace this one.
    await queryClient.cancelQueries({ queryKey: detailKey(id) });
    if (changed) queryClient.setQueryData(detailKey(id), changed);
    else void queryClient.invalidateQueries({ queryKey: detailKey(id) });
    void queryClient.invalidateQueries({ queryKey: [...OPERATORS_KEY, 'list'] });
    // The change may concern what this operator sees of themselves.
    void auth.check();
  };

  return (
    <Page title={operator?.displayName ?? t('operators:title')}>
      <div className="mt-2 flex max-w-2xl flex-col gap-4">
        <Link to="/operators" className="inline-flex min-h-11 items-center self-start underline">
          {t('back')}
        </Link>
        <NoticeRegion notice={notice} />
        {!operator ? (
          query.isError ? (
            <ErrorState error={query.error} onRetry={() => void query.refetch()} />
          ) : (
            <LoadingState />
          )
        ) : (
          <>
            {query.isError && (
              <ErrorState error={query.error} onRetry={() => void query.refetch()} />
            )}
            <Sections operator={operator} reload={reload} accept={accept} report={setNotice} />
          </>
        )}
      </div>
    </Page>
  );
}

type Action = 'status' | 'password' | 'devices';

function Sections({ operator, reload, accept, report }: RecordProps) {
  const { t } = useT();
  const { auth, me, canManage } = useSession();
  const time = useTime();
  const [action, setAction] = useState<{ kind: Action; status: Operator['status'] }>();
  const self = operator.id === me.id;
  const name = operator.displayName;
  const identity = `${name} (${operator.username})`;
  // Only hides what the server would refuse anyway. An older server does not say: offer it then.
  const may = (action: keyof NonNullable<Operator['callerAccess']>) =>
    canManage && (operator.callerAccess?.[action] ?? true);
  const mayStatus = !self && may('changeStatus');
  const mayReset = !self && may('reset');
  const maySignOut = may('revokeSessions');
  const path = { operatorId: operator.id };
  const open = (kind: Action) => {
    report(undefined);
    setAction({ kind, status: operator.status });
  };
  const close = () => setAction(undefined);
  const done = (text: string, changed?: Operator) => {
    close();
    report({ text });
    void accept(changed);
  };
  const shared = {
    identity,
    version: operator.version,
    reload: async () => (await reload())?.version,
    current: t('operators:currentStatus', { status: t(`operators:${operator.status}`) }),
    onClose: close,
    report,
  };
  const disabling = action?.status === 'active';

  return (
    <>
      <p>
        <span className="break-words">{operator.username}</span>
        {' · '}
        <strong>{t(`operators:${operator.status}`)}</strong>
      </p>
      {operator.mustChangeBy && (
        <p className="text-sm text-muted-foreground">
          {/* The server's clock decides, never this device's. */}
          {operator.mustChangeExpired
            ? t('operators:resetNeeded')
            : t('operators:temporaryUntil', { time: time(operator.mustChangeBy) })}
        </p>
      )}
      {canManage && self && <p className="text-sm">{t('operators:selfNotice')}</p>}
      {may('rename') && (
        <Section title={t('operators:details')}>
          <Rename operator={operator} reload={reload} accept={accept} report={report} />
        </Section>
      )}
      {(mayStatus || mayReset || maySignOut) && (
        <div className="flex flex-wrap gap-2 border-t border-border pt-4">
          {mayStatus && (
            <Button variant="outline" onClick={() => open('status')}>
              {t(operator.status === 'active' ? 'operators:disable' : 'operators:enable')}
            </Button>
          )}
          {mayReset && (
            <Button variant="outline" onClick={() => open('password')}>
              {t('operators:resetPassword')}
            </Button>
          )}
          {maySignOut && (
            <Button variant="outline" onClick={() => open('devices')}>
              {t('operators:signOutDevices')}
            </Button>
          )}
        </div>
      )}
      <Section title={t('operators:assignments')}>
        <AccessEditor operator={operator} reload={reload} accept={accept} report={report} />
      </Section>

      {canManage && action?.kind === 'status' && (
        <ActionDialog
          {...shared}
          title={t(disabling ? 'operators:disable' : 'operators:enable')}
          body={t(disabling ? 'operators:disableConfirm' : 'operators:enableConfirm', { name })}
          confirm={t(disabling ? 'operators:disable' : 'operators:enable')}
          field={{ name: 'reason', label: t('reason'), schema: statusReasonSchema }}
          blocked={
            operator.status === action.status
              ? undefined
              : t(
                  disabling
                    ? 'errors:problem.operator_already_disabled'
                    : 'errors:problem.operator_not_disabled',
                )
          }
          send={(reason, version, idempotencyKey) =>
            auth.client.request(
              'post',
              disabling ? '/operators/{operatorId}/disable' : '/operators/{operatorId}/enable',
              { path, body: { version, reason }, idempotencyKey },
            )
          }
          onDone={(changed) =>
            done(t(disabling ? 'operators:disabledDone' : 'operators:enabledDone'), changed)
          }
        />
      )}
      {canManage && action?.kind === 'password' && (
        <ActionDialog
          {...shared}
          title={t('operators:resetPassword')}
          body={t('operators:resetPasswordConfirm', { name })}
          confirm={t('operators:resetPassword')}
          field={{
            name: 'temporaryPassword',
            label: t('operators:temporaryPassword'),
            hint: t('operators:temporaryPasswordHint'),
            secret: true,
            schema: resetPasswordSchema,
          }}
          send={(temporaryPassword, version, idempotencyKey) =>
            auth.client.request('post', '/operators/{operatorId}/reset-password', {
              path,
              body: { version, temporaryPassword },
              idempotencyKey,
            })
          }
          onDone={(changed) => done(t('operators:passwordReset'), changed)}
        />
      )}
      {canManage && action?.kind === 'devices' && (
        <ActionDialog
          {...shared}
          title={t('operators:signOutDevices')}
          body={
            self
              ? t('operators:signOutSelfConfirm')
              : t('operators:signOutDevicesConfirm', { name })
          }
          confirm={t('operators:signOutDevices')}
          repeatable={false}
          send={async () => {
            await auth.client.request('delete', '/operators/{operatorId}/sessions', { path });
            return undefined;
          }}
          onDone={() => done(t('operators:signedOutDone'))}
        />
      )}
    </>
  );
}

function Rename({ operator, reload, accept, report }: RecordProps) {
  const { t } = useT();
  const { auth } = useSession();
  const problem = useProblemText();
  const fieldMessage = useFieldText();
  const { busy, run } = useCommand(auth);
  // `base` is the saved name the typing started from, so another person's rename is noticed.
  const [draft, setDraft] = useState<{ base: string; value: string }>();
  const [code, setCode] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [refused, setRefused] = useState(false);
  const [reloaded, setReloaded] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const [refusals, setRefusals] = useState(0);
  useEffect(() => {
    if (refusals > 0) input.current?.focus();
  }, [refusals]);
  const saved = operator.displayName;
  const value = draft?.value ?? saved;
  const dirty = value.trim() !== saved;
  const stale = refused || (dirty && draft !== undefined && draft.base !== saved);
  // The server now says what was typed (a lost answer that had arrived, or someone else).
  if (draft && !dirty && draft.base !== saved) {
    setDraft(undefined);
    setRefused(false);
    setReloaded(false);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (stale || !dirty) return;
    report(undefined);
    setMessage(undefined);
    const checked = validateForm(renameOperatorSchema, { displayName: value });
    setCode(checked.ok ? undefined : checked.errors.displayName);
    if (!checked.ok) return setRefusals((count) => count + 1);
    const body = { version: operator.version, displayName: checked.data.displayName };
    const outcome = await run(JSON.stringify(body), () =>
      auth.client.request('patch', '/operators/{operatorId}', {
        path: { operatorId: operator.id },
        body,
      }),
    );
    if (!outcome) return;
    if (outcome.ok) {
      setDraft(undefined);
      setReloaded(false);
      report({ text: t('operators:renamed') });
      return void accept(outcome.value);
    }
    if (hasCode(outcome.error, 'stale_version')) return setRefused(true);
    const field = serverFields(outcome.error).displayName;
    setCode(field);
    if (field) setRefusals((count) => count + 1);
    if (outcomeUnknown(outcome.error)) void reload();
    if (isForbidden(outcome.error)) {
      report({ text: problem(outcome.error), failed: true });
      // What may be done has changed.
      void reload();
    } else setMessage(problem(outcome.error));
  }

  async function refresh() {
    const latest = await reload();
    if (!latest) return setMessage(t('errors:network'));
    setDraft((old) => old && { ...old, base: latest.displayName });
    setRefused(false);
    setReloaded(true);
    setMessage(undefined);
  }

  return (
    <form
      method="post"
      noValidate
      onSubmit={(event) => void submit(event)}
      className="flex max-w-sm flex-col gap-3"
    >
      {stale && <StaleNotice onReload={() => void refresh()} />}
      {reloaded && dirty && (
        <p className="text-sm font-medium">{t('operators:currentName', { name: saved })}</p>
      )}
      <FormError>{message ?? (code && t('errors:problem.validation_failed'))}</FormError>
      <TextField
        ref={input}
        readOnly={busy}
        label={t('operators:displayName')}
        autoComplete="off"
        required
        value={value}
        onChange={(event) => {
          const next = event.target.value;
          setDraft(
            next === saved ? undefined : { base: draft && dirty ? draft.base : saved, value: next },
          );
        }}
        error={fieldMessage(code)}
      />
      <Button type="submit" className="self-start" aria-disabled={busy || stale || !dirty}>
        {t(busy ? 'saving' : 'operators:saveName')}
      </Button>
    </form>
  );
}
