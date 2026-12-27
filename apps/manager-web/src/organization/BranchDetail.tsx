import { archiveBranchSchema, branchNameSchema, validateForm } from '@club/ui-shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { FormError, TextField } from '../components/ui/form';
import { useT } from '../i18n';
import {
  hasCode,
  isForbidden,
  outcomeUnknown,
  serverFields,
  useCommand,
  useSession,
  type Branch,
  BRANCHES_KEY,
} from '../shared/data';
import {
  ActionDialog,
  NoticeRegion,
  StaleNotice,
  useFieldText,
  useProblemText,
  type Report,
} from '../shared/parts';
import { Page } from '../pages/pages';
import { useTracked } from '../permissionSets/data';
import { useBranchList, useMayManageBranches, useNotice } from './data';

export function BranchDetail() {
  const { branchId = '' } = useParams();
  // Another branch in the address gets a fresh form.
  return <Detail key={branchId} id={branchId} />;
}

/** Puts the server's answer in the list, over any older answer still on its way. */
function useApply() {
  const queryClient = useQueryClient();
  return async (changed: Branch) => {
    await queryClient.cancelQueries({ queryKey: BRANCHES_KEY });
    queryClient.setQueryData<Branch[]>(BRANCHES_KEY, (old) =>
      old?.map((other) => (other.id === changed.id ? changed : other)),
    );
    void queryClient.invalidateQueries({ queryKey: BRANCHES_KEY });
  };
}

function Detail({ id }: { id: string }) {
  const { t } = useT();
  const branches = useBranchList();
  const mayRename = useMayManageBranches(id);
  const mayArchive = useMayManageBranches();
  const location = useLocation();
  const navigate = useNavigate();
  const { notice, area, report } = useNotice(() =>
    (location.state as { created?: boolean } | null)?.created
      ? { text: t('organization:branchCreated') }
      : undefined,
  );
  useEffect(() => {
    if (location.state) void navigate(location.pathname, { replace: true, state: null });
  }, [location, navigate]);
  const [archiving, setArchiving] = useState(false);
  const branch = branches.data?.find((other) => other.id === id);
  const active = branch?.status === 'active';

  return (
    <Page title={branch?.name ?? t('organization:branches')}>
      <div className="mt-2 flex max-w-xl flex-col gap-4">
        <Link to="/branches" className="inline-flex min-h-11 items-center self-start underline">
          {t('back')}
        </Link>
        <div ref={area} tabIndex={-1}>
          <NoticeRegion notice={notice} />
        </div>
        {branches.isError && (
          <ErrorState error={branches.error} onRetry={() => void branches.refetch()} />
        )}
        {!branches.data ? (
          !branches.isError && <LoadingState />
        ) : !branch ? (
          <p role="status">{t('organization:branchGone')}</p>
        ) : (
          <>
            <dl className="flex flex-wrap gap-6">
              <div>
                <dt className="text-sm font-medium">{t('organization:branchCode')}</dt>
                <dd>{branch.code}</dd>
              </div>
              <div>
                <dt className="text-sm font-medium">{t('status')}</dt>
                <dd>{t(`organization:${branch.status}`)}</dd>
              </div>
            </dl>
            {active && mayRename && <Rename branch={branch} report={report} />}
            {active && mayArchive && (
              <Button
                variant="outline"
                className="self-start"
                onClick={() => {
                  report(undefined);
                  setArchiving(true);
                }}
              >
                {t('organization:archive')}
              </Button>
            )}
            {archiving && (
              <Archive branch={branch} report={report} onClose={() => setArchiving(false)} />
            )}
          </>
        )}
      </div>
    </Page>
  );
}

function Archive({
  branch,
  report,
  onClose,
}: {
  branch: Branch;
  report: Report;
  onClose: () => void;
}) {
  const { t } = useT();
  const { auth } = useSession();
  const branches = useBranchList();
  const tracked = useTracked(BRANCHES_KEY);
  const apply = useApply();
  // No answer to our own request: it may be what archived the branch. Pressing again, with the same
  // key, gets the server's first answer, so that is not blocked as somebody else's archive.
  const [unanswered, setUnanswered] = useState(false);
  return (
    <ActionDialog<Branch>
      title={t('organization:archive')}
      identity={`${branch.name} (${branch.code})`}
      body={t('organization:archiveConfirm', { name: branch.name })}
      confirm={t('organization:archive')}
      field={{
        name: 'reason',
        label: `${t('reason')} (${t('optional')})`,
        hint: t('organization:reasonHint'),
        optional: true,
        schema: archiveBranchSchema,
      }}
      version={branch.version}
      reload={async () => {
        const answer = await branches.refetch();
        return answer.isError
          ? undefined
          : answer.data?.find((other) => other.id === branch.id)?.version;
      }}
      blocked={
        branch.status === 'archived' && !unanswered
          ? t('errors:problem.branch_already_archived')
          : undefined
      }
      send={async (reason, version, idempotencyKey) => {
        try {
          return await tracked(
            () =>
              auth.client.request('post', '/branches/{branchId}/archive', {
                path: { branchId: branch.id },
                body: { version, ...(reason ? { reason } : {}) },
                idempotencyKey,
              }),
            apply,
          );
        } catch (error) {
          setUnanswered(outcomeUnknown(error));
          throw error;
        }
      }}
      onDone={() => {
        onClose();
        report({ text: t('organization:branchArchived') });
      }}
      onClose={onClose}
      report={report}
    />
  );
}

function Rename({ branch, report }: { branch: Branch; report: Report }) {
  const { t } = useT();
  const { auth } = useSession();
  const branches = useBranchList();
  const tracked = useTracked(BRANCHES_KEY);
  const apply = useApply();
  const problem = useProblemText();
  const fieldMessage = useFieldText();
  const { busy, run } = useCommand(auth);
  /** `base`: the saved name the typing started from. */
  const [draft, setDraft] = useState<{ base: string; name: string }>();
  const [refused, setRefused] = useState(false);
  const [reloaded, setReloaded] = useState(false);
  const [code, setCode] = useState<string>();
  const [message, setMessage] = useState<string>();
  const input = useRef<HTMLInputElement>(null);

  const name = draft?.name ?? branch.name;
  const dirty = name.trim() !== branch.name;
  const stale = refused || (dirty && draft?.base !== branch.name);
  if (draft && !dirty && draft.base !== branch.name) {
    setDraft(undefined);
    setRefused(false);
    setReloaded(false);
  }
  const cannotSave = busy || stale || !dirty;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (cannotSave) return;
    setMessage(undefined);
    const checked = validateForm(branchNameSchema, { name });
    setCode(checked.ok ? undefined : checked.errors.name);
    if (!checked.ok) return input.current?.focus();
    report(undefined);
    const body = { version: branch.version, name: checked.data.name };
    const outcome = await run(JSON.stringify(body), () =>
      tracked(
        () =>
          auth.client.request('patch', '/branches/{branchId}', {
            path: { branchId: branch.id },
            body,
          }),
        apply,
      ),
    );
    if (!outcome) return;
    if (outcome.ok) {
      setDraft(undefined);
      setReloaded(false);
      report({ text: t('organization:branchRenamed') });
      return;
    }
    const { error } = outcome;
    if (hasCode(error, 'stale_version')) return setRefused(true);
    if (hasCode(error, 'forbidden')) return report({ text: problem(error), failed: true });
    setCode(serverFields(error).name);
    setMessage(problem(error));
    if (isForbidden(error) || hasCode(error, 'not_found')) void branches.refetch();
  }

  async function refresh() {
    const answer = await branches.refetch();
    const latest = answer.data?.find((other) => other.id === branch.id);
    if (answer.isError || !latest) return setMessage(t('errors:network'));
    setDraft((old) => old && { ...old, base: latest.name });
    setRefused(false);
    setReloaded(true);
    setMessage(undefined);
    input.current?.focus();
  }

  return (
    <form
      method="post"
      noValidate
      onSubmit={(event) => void submit(event)}
      className="flex flex-col gap-3"
    >
      <TextField
        ref={input}
        label={t('name')}
        autoComplete="off"
        required
        readOnly={busy}
        value={name}
        onChange={(event) => {
          const next = event.target.value;
          report(undefined);
          setCode(undefined);
          setMessage(undefined);
          setDraft({ base: draft && dirty ? draft.base : branch.name, name: next });
        }}
        hint={reloaded && dirty ? t('organization:savedNow', { value: branch.name }) : undefined}
        error={fieldMessage(code)}
      />
      {stale && <StaleNotice onReload={() => void refresh()} />}
      <FormError>{message ?? (code && t('errors:problem.validation_failed'))}</FormError>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" aria-disabled={cannotSave}>
          {t(busy ? 'saving' : 'organization:saveName')}
        </Button>
        {dirty && (
          <Button
            variant="outline"
            aria-disabled={busy}
            onClick={() => {
              if (busy) return;
              if (refused) void branches.refetch();
              setDraft(undefined);
              setRefused(false);
              setReloaded(false);
              setCode(undefined);
              setMessage(undefined);
            }}
          >
            {t('operators:discard')}
          </Button>
        )}
      </div>
    </form>
  );
}
