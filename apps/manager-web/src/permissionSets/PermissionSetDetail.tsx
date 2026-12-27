import {
  allBranchesOnly,
  applyPermissionChanges,
  mayPutInSet,
  NO_CHANGES,
  permissionLock,
  permissionSetNameSchema,
  togglePermission,
  validateForm,
  type PermissionChanges,
  type PermissionKey,
} from '@club/ui-shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { FormError, TextField } from '../components/ui/form';
import { Modal } from '../components/ui/modal';
import { useT } from '../i18n';
import {
  hasCode,
  isForbidden,
  serverFields,
  SETS_KEY,
  useBranches,
  useCommand,
  useSession,
  type PermissionSet,
} from '../shared/data';
import {
  ActionDialog,
  NoticeRegion,
  Section,
  StaleNotice,
  useFieldText,
  useProblemText,
  type Notice,
  type Report,
} from '../shared/parts';
import { Page } from '../pages/pages';
import {
  setKey,
  useCatalogue,
  useMayManage,
  usePermissionSet,
  useSetOperators,
  useTracked,
  type PermissionDefinition,
  type SetOperator,
} from './data';
import { KeyList, LOCK_TEXT, PermissionChecklist, PermissionSummary } from './parts';

export function PermissionSetDetail() {
  const { setId = '' } = useParams();
  // Another set in the address gets a fresh form.
  return <Detail key={setId} id={setId} />;
}

function Detail({ id }: { id: string }) {
  const { t } = useT();
  const mayManage = useMayManage();
  const current = usePermissionSet(id);
  const catalogue = useCatalogue();
  const usage = useSetOperators(id);
  const location = useLocation();
  const navigate = useNavigate();
  const [notice, setNotice] = useState<Notice | undefined>(() =>
    (location.state as { created?: boolean } | null)?.created
      ? { text: t('permissionSets:created') }
      : undefined,
  );
  const noticeArea = useRef<HTMLDivElement>(null);
  const [reports, setReports] = useState(0);
  useEffect(() => {
    if (reports === 0) return;
    // After a closing dialog has given focus back to its button.
    const timer = setTimeout(() => noticeArea.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [reports]);
  const report: Report = (next) => {
    setNotice(next);
    if (next) setReports((count) => count + 1);
  };
  useEffect(() => {
    if (location.state) void navigate(location.pathname, { replace: true, state: null });
  }, [location, navigate]);
  // A deleted set may still be in the cache: the server's answer counts.
  const gone = current.isError && hasCode(current.error, 'not_found');
  const set = gone ? undefined : current.data;
  const users = usage.data;
  // A set with an owner-only permission is for an Owner to change or delete (ADR 0021).
  const ownerOnlySet = Boolean(
    set?.permissions.some((key) =>
      catalogue.data?.some(
        (other) => other.key === key && other.ownerOnly && !other.callerMayGrant,
      ),
    ),
  );
  const failed = [current, catalogue].find(
    (query) => query.isError && !(query === current && gone),
  );

  return (
    <Page title={set?.name ?? t('permissionSets:title')}>
      <div className="mt-2 flex max-w-3xl flex-col gap-4">
        <Link
          to="/permission-sets"
          className="inline-flex min-h-11 items-center self-start underline"
        >
          {t('back')}
        </Link>
        <div ref={noticeArea} tabIndex={-1}>
          <NoticeRegion notice={notice} />
        </div>
        {failed && <ErrorState error={failed.error} onRetry={() => void failed.refetch()} />}
        {gone ? (
          <p role="status">{t('permissionSets:gone')}</p>
        ) : !set || !catalogue.data ? (
          !failed && <LoadingState />
        ) : (
          <>
            {mayManage && set.systemKey === undefined && !ownerOnlySet ? (
              <Editor
                set={set}
                definitions={catalogue.data}
                catalogueChecked={!catalogue.isFetching && !catalogue.isError}
                refetchCatalogue={() => void catalogue.refetch()}
                users={users}
                usageChecked={!usage.isFetching && !usage.isError}
                usageFetching={usage.isFetching}
                refetchSet={current.refetch}
                refetchUsage={async () => {
                  const answer = await usage.refetch();
                  return answer.isError ? undefined : answer.data;
                }}
                report={report}
              />
            ) : (
              <>
                <p className="text-sm font-medium">
                  {set.systemKey !== undefined
                    ? t('permissionSets:readOnly')
                    : mayManage && ownerOnlySet
                      ? t('permissionSets:ownerOnlySet')
                      : t('permissionSets:viewOnly')}
                  {set.systemKey === 'owner' && ` ${t('permissionSets:ownerAll')}`}
                </p>
                <Actions
                  set={set}
                  refetchSet={current.refetch}
                  users={users}
                  report={report}
                  deleteAllowed={!ownerOnlySet}
                />
                <Section title={t('permissionSets:permissions')}>
                  {set.permissions.length === 0 ? (
                    <p>{t('permissionSets:noPermissions')}</p>
                  ) : (
                    <PermissionSummary definitions={catalogue.data} keys={set.permissions} />
                  )}
                </Section>
              </>
            )}
            <Section title={t('permissionSets:usedBy')}>
              {users ? (
                <Users users={users} />
              ) : usage.isError ? (
                <>
                  <p className="text-sm font-medium">{t('permissionSets:usageUnknown')}</p>
                  <ErrorState error={usage.error} onRetry={() => void usage.refetch()} />
                </>
              ) : (
                <LoadingState />
              )}
            </Section>
          </>
        )}
      </div>
    </Page>
  );
}

function Users({ users }: { users: SetOperator[] }) {
  const { t } = useT();
  const branches = useBranches();
  const branchName = (branchId: string) =>
    branches.data?.find((branch) => branch.id === branchId)?.name ??
    t('permissionSets:unknownBranch');
  if (users.length === 0) return <p>{t('permissionSets:unused')}</p>;
  // A branch is not called unknown while the names are still on their way.
  if (!branches.data && !branches.isError) return <LoadingState />;
  return (
    <ul className="flex flex-col gap-2">
      {users.map((operator) => (
        <li key={operator.operatorId}>
          <Link
            to={`/operators/${operator.operatorId}`}
            className="flex min-h-11 flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 hover:bg-muted"
          >
            <span className="min-w-0 break-words">
              <span className="block font-semibold">{operator.displayName}</span>
              <span className="block text-sm text-muted-foreground">
                {operator.username}
                {operator.status === 'disabled' && ` (${t('permissionSets:disabledOperator')})`}
              </span>
            </span>
            <span className="text-sm">
              {[
                ...(operator.allBranches ? [t('permissionSets:allBranches')] : []),
                ...operator.branchIds.map(branchName),
              ].join(', ')}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

type RefetchSet = ReturnType<typeof usePermissionSet>['refetch'];

/** Duplicate and delete. */
function Actions({
  set,
  refetchSet,
  users,
  report,
  busy = false,
  deleteAllowed = true,
}: {
  set: PermissionSet;
  refetchSet: RefetchSet;
  users: SetOperator[] | undefined;
  report: Report;
  busy?: boolean;
  deleteAllowed?: boolean;
}) {
  const { t } = useT();
  const { auth } = useSession();
  const mayManage = useMayManage();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const tracked = useTracked();
  const inUseId = useId();
  const [deleting, setDeleting] = useState(false);
  if (!mayManage) return null;
  const deletable = set.systemKey === undefined && deleteAllowed;
  const used = users !== undefined && users.length > 0;
  const reload = async () => {
    const answer = await refetchSet();
    return answer.isError ? undefined : answer.data?.version;
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <Link
          to={`/permission-sets/new?copy=${encodeURIComponent(set.id)}`}
          className="inline-flex min-h-11 items-center rounded-md border border-input px-4 text-sm font-medium hover:bg-muted"
        >
          {t('permissionSets:duplicate')}
        </Link>
        {deletable && (
          <Button
            variant="outline"
            aria-disabled={used || busy}
            aria-describedby={used ? inUseId : undefined}
            onClick={() => {
              if (used || busy) return;
              report(undefined);
              setDeleting(true);
            }}
          >
            {t('delete')}
          </Button>
        )}
      </div>
      {deletable && used && (
        <p id={inUseId} className="text-sm">
          {t('permissionSets:inUse')}
        </p>
      )}
      {deleting && deletable && (
        <ActionDialog<boolean>
          title={t('delete')}
          identity={set.name}
          body={t('permissionSets:deleteConfirm')}
          confirm={t('delete')}
          version={set.version}
          reload={reload}
          current={t('permissionSets:currentName', { name: set.name })}
          blocked={used ? t('permissionSets:inUse') : undefined}
          send={async (_value, version, idempotencyKey) => {
            try {
              await tracked(
                () =>
                  auth.client.request('delete', '/permission-sets/{permissionSetId}', {
                    path: { permissionSetId: set.id },
                    query: { version },
                    idempotencyKey,
                  }),
                // The set is taken out of the cache after leaving (onDone), so that this screen
                // does not call it gone first. This covers a screen that was already left.
                () => void queryClient.invalidateQueries({ queryKey: SETS_KEY, exact: true }),
              );
            } catch (error) {
              // Someone was given it, or it has gone: show what is true now.
              if (hasCode(error, 'permission_set_in_use')) {
                void queryClient.invalidateQueries({ queryKey: ['operators', 'list'] });
              }
              if (hasCode(error, 'not_found')) void refetchSet();
              throw error;
            }
            return true;
          }}
          onDone={() => {
            void (async () => {
              await navigate('/permission-sets', { state: { deleted: true } });
              await queryClient.cancelQueries({ queryKey: SETS_KEY });
              queryClient.setQueryData<PermissionSet[]>(SETS_KEY, (old) =>
                old?.filter((other) => other.id !== set.id),
              );
              queryClient.removeQueries({ queryKey: setKey(set.id) });
              void queryClient.invalidateQueries({ queryKey: SETS_KEY });
            })();
          }}
          onClose={() => setDeleting(false)}
          report={report}
        />
      )}
    </div>
  );
}

/** What the operator asked for, not the set as it was at the time. */
interface Draft {
  /** The saved set the editing started from, so another person's change is noticed. */
  base: string;
  name?: string | undefined;
  changes: PermissionChanges;
}

const signature = (set: PermissionSet) => JSON.stringify([set.name, [...set.permissions].sort()]);

function Editor({
  set,
  refetchSet,
  definitions,
  catalogueChecked,
  refetchCatalogue,
  users,
  usageChecked,
  usageFetching,
  refetchUsage,
  report,
}: {
  set: PermissionSet;
  refetchSet: RefetchSet;
  definitions: PermissionDefinition[];
  /** The catalogue was loaded and nothing newer is being asked for. */
  catalogueChecked: boolean;
  refetchCatalogue: () => void;
  users: SetOperator[] | undefined;
  /** The number of users is the one just asked for, not an older answer. */
  usageChecked: boolean;
  usageFetching: boolean;
  refetchUsage: () => Promise<SetOperator[] | undefined>;
  report: Report;
}) {
  const { t } = useT();
  const { auth, me } = useSession();
  const queryClient = useQueryClient();
  const tracked = useTracked();
  const problem = useProblemText();
  const fieldMessage = useFieldText();
  const { busy, run } = useCommand(auth);
  const [draft, setDraft] = useState<Draft>();
  const [refused, setRefused] = useState(false);
  const [reloaded, setReloaded] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [code, setCode] = useState<string>();
  const [message, setMessage] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  // The Reload button goes away when it has worked: focus moves on to Save.
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    if (reloads > 0) saveButton.current?.focus();
  }, [reloads]);
  // Rises with each refused name, so that focus returns to the field once its error is shown.
  const [refusals, setRefusals] = useState(0);
  useEffect(() => {
    if (refusals > 0) input.current?.focus();
  }, [refusals]);

  const savedSignature = signature(set);
  // A key the server has since retired grants nothing, has no checkbox and would be refused.
  const saved = set.permissions.filter((key) => definitions.some((other) => other.key === key));
  const name = draft?.name ?? set.name;
  // An untouched stored name is never a rename, whatever trimming would do to it.
  const renamed = draft?.name !== undefined && name.trim() !== set.name;
  const { keys, added, removed } = applyPermissionChanges(saved, draft?.changes ?? NO_CHANGES);
  const dirty = renamed || added.length > 0 || removed.length > 0;
  const stale = refused || (dirty && draft?.base !== savedSignature);
  // Edits that change nothing are forgotten, also when it is the server's set that caught up.
  if (draft && !dirty && draft.base !== savedSignature) {
    setDraft(undefined);
    setRefused(false);
    setReloaded(false);
  }
  // A confirmation belongs to the set it showed, and does not come back by itself.
  if (confirming && (stale || !dirty)) setConfirming(false);

  const singleBranchUse = Boolean(users?.some(({ branchIds }) => branchIds.length > 0));
  const definition = (key: string) => definitions.find((other) => other.key === key);
  const lockOf = (key: string) =>
    // What the set has now may be ticked again: that is only taking back a change.
    saved.includes(key)
      ? undefined
      : permissionLock(me.permissions, key, singleBranchUse, definition(key));
  const lockText = (key: string) => {
    const lock = lockOf(key);
    return lock && t(LOCK_TEXT[lock]);
  };
  // The server refuses any save whose result has one of these.
  const unheld = keys.some((key) => !mayPutInSet(me.permissions, key, definition(key)));
  const blockedAddition = added.some((key) => lockOf(key) !== undefined);
  // A key missing from the catalogue is left out of what is sent. That is only right if the
  // catalogue is the server's own answer, and not an old one that a failed load left behind.
  const dropsKeys = saved.length !== set.permissions.length;
  const catalogueInDoubt = dropsKeys && added.length + removed.length > 0 && !catalogueChecked;
  const cannotSave = busy || stale || !dirty || unheld || blockedAddition;
  const endsMobile = removed.includes('mobile.use') && users?.length !== 0;
  const includesMe = users?.some(({ operatorId }) => operatorId === me.id);

  const change = (next: Partial<Draft>) => {
    report(undefined);
    setMessage(undefined);
    setDraft({
      base: draft && dirty ? draft.base : savedSignature,
      name: draft?.name,
      changes: draft?.changes ?? NO_CHANGES,
      ...next,
    });
  };
  const discard = () => {
    setDraft(undefined);
    setRefused(false);
    setReloaded(false);
    setCode(undefined);
    setMessage(undefined);
  };

  function ask(event: FormEvent) {
    event.preventDefault();
    if (cannotSave) return;
    setMessage(undefined);
    // A stored name is not judged again when it is not being changed.
    const checked = validateForm(permissionSetNameSchema, { name: renamed ? name : 'unchanged' });
    setCode(checked.ok ? undefined : checked.errors.name);
    if (!checked.ok) return setRefusals((count) => count + 1);
    // The number of operators affected is asked for again.
    void refetchUsage();
    if (dropsKeys) refetchCatalogue();
    setConfirming(true);
  }

  async function save() {
    setConfirming(false);
    report(undefined);
    setMessage(undefined);
    const body = {
      version: set.version,
      ...(renamed ? { name: name.trim() } : {}),
      // Keys of a newer server are sent back as they came.
      ...(added.length + removed.length > 0 ? { permissions: keys as PermissionKey[] } : {}),
    };
    const outcome = await run(JSON.stringify(body), (idempotencyKey) =>
      tracked(
        () =>
          auth.client.request('patch', '/permission-sets/{permissionSetId}', {
            path: { permissionSetId: set.id },
            body,
            idempotencyKey,
          }),
        async (changed) => {
          // An older answer still on its way must not replace this one.
          await queryClient.cancelQueries({ queryKey: SETS_KEY });
          queryClient.setQueryData<PermissionSet>(setKey(changed.id), changed);
          queryClient.setQueryData<PermissionSet[]>(SETS_KEY, (old) =>
            old?.map((other) => (other.id === changed.id ? changed : other)),
          );
        },
      ),
    );
    if (!outcome) return;
    if (outcome.ok) {
      discard();
      report({ text: t('permissionSets:saved') });
      return;
    }
    const { error } = outcome;
    if (hasCode(error, 'stale_version')) return setRefused(true);
    if (hasCode(error, 'permission_set_name_taken')) {
      setCode('permission_set_name_taken');
      return setRefusals((count) => count + 1);
    }
    const fields = serverFields(error);
    if (fields.name) {
      setCode(fields.name);
      return setRefusals((count) => count + 1);
    }
    if (Object.keys(fields).some((field) => field.startsWith('permissions'))) {
      const latest = await refetchUsage();
      const singleBranch =
        latest !== undefined &&
        latest.some(({ branchIds }) => branchIds.length > 0) &&
        added.some((key) => allBranchesOnly({ permissions: [key] }));
      return setMessage(
        t(singleBranch ? 'permissionSets:allBranchesNeeded' : 'permissionSets:permissionRefused'),
      );
    }
    // The permission to do this has gone, and with it this form: say so where it stays.
    if (hasCode(error, 'forbidden')) return report({ text: problem(error), failed: true });
    setMessage(problem(error, true));
    // The set may have gone, or be other than shown: the server tells.
    if (isForbidden(error) || hasCode(error, 'not_found')) void refetchSet();
  }

  async function refresh() {
    const answer = await refetchSet();
    const latest = answer.data;
    if (answer.isError || !latest) return setMessage(t('errors:network'));
    void refetchUsage();
    // Only what still differs is kept: a change someone else has made meanwhile is not held on to,
    // where it could later undo their next one.
    setDraft((old) => {
      if (!old) return old;
      const stored = latest.permissions.filter((key) =>
        definitions.some((other) => other.key === key),
      );
      const { added, removed } = applyPermissionChanges(stored, old.changes);
      return {
        base: signature(latest),
        name: old.name?.trim() === latest.name ? undefined : old.name,
        changes: { added, removed },
      };
    });
    setReloads((count) => count + 1);
    setRefused(false);
    setReloaded(true);
    setMessage(undefined);
  }

  return (
    <>
      <Actions set={set} refetchSet={refetchSet} users={users} report={report} busy={busy} />
      <form method="post" noValidate onSubmit={ask} className="flex flex-col gap-4">
        <div className="max-w-sm">
          <TextField
            ref={input}
            label={t('permissionSets:name')}
            autoComplete="off"
            required
            readOnly={busy}
            value={name}
            onChange={(event) => {
              const next = event.target.value;
              setCode(undefined);
              change({ name: next === set.name ? undefined : next });
            }}
            error={
              code === 'permission_set_name_taken'
                ? t('errors:problem.permission_set_name_taken')
                : fieldMessage(code)
            }
          />
        </div>
        <Section title={t('permissionSets:permissions')}>
          <p className="text-sm">{t('permissionSets:manageNeedsView')}</p>
          <PermissionChecklist
            definitions={definitions}
            keys={keys}
            busy={busy}
            lock={lockText}
            onToggle={(key, wanted) =>
              change({
                changes: togglePermission(draft?.changes ?? NO_CHANGES, saved, key, wanted),
              })
            }
          />
        </Section>
        {stale && <StaleNotice onReload={() => void refresh()} />}
        {dirty && (
          <div className="flex flex-col gap-2 rounded-md bg-muted p-3">
            <p className="text-sm font-semibold">{t('permissionSets:yourChanges')}</p>
            {reloaded && (
              <p className="text-sm">{t('permissionSets:currentName', { name: set.name })}</p>
            )}
            {renamed && (
              <p className="text-sm">{t('permissionSets:renameTo', { name: name.trim() })}</p>
            )}
            <KeyList title={t('permissionSets:adding')} keys={added} />
            <KeyList title={t('permissionSets:removing')} keys={removed} />
          </div>
        )}
        {unheld && <p className="text-sm font-medium">{t('permissionSets:holdsUnheld')}</p>}
        {blockedAddition && (
          <p className="text-sm font-medium">{t('permissionSets:allBranchesNeeded')}</p>
        )}
        {/* A message is about unsaved changes. With none left, as when the reload after a lost
            answer shows that the save arrived, "press again" would point at a disabled button. */}
        <FormError>
          {(dirty ? message : undefined) ?? (code && t('errors:problem.validation_failed'))}
        </FormError>
        <div className="flex flex-wrap gap-2">
          <Button ref={saveButton} type="submit" aria-disabled={cannotSave}>
            {t(busy ? 'saving' : 'permissionSets:save')}
          </Button>
          {dirty && (
            <Button
              variant="outline"
              aria-disabled={busy}
              onClick={() => {
                if (busy) return;
                // After a refusal the set on the screen is old.
                if (refused) void refetchSet();
                discard();
                input.current?.focus();
              }}
            >
              {t('permissionSets:discard')}
            </Button>
          )}
        </div>
      </form>
      {confirming && !stale && (
        <Modal
          title={t('permissionSets:save')}
          description={
            <>
              <p>{t('permissionSets:saveConfirm', { name: set.name })}</p>
              <p role="status" className="font-semibold">
                {usageFetching
                  ? t('loading')
                  : users && usageChecked
                    ? t('permissionSets:affected', { count: users.length })
                    : t('permissionSets:usageUnknown')}
              </p>
              {!usageFetching && includesMe && <p>{t('permissionSets:includesYou')}</p>}
              {endsMobile && <p>{t('permissionSets:endsMobile')}</p>}
            </>
          }
          onClose={() => setConfirming(false)}
        >
          {renamed && (
            <p className="text-sm">{t('permissionSets:renameTo', { name: name.trim() })}</p>
          )}
          <KeyList title={t('permissionSets:adding')} keys={added} />
          <KeyList title={t('permissionSets:removing')} keys={removed} />
          {/* Why Confirm is off. */}
          {!usageFetching && !usageChecked && (
            <div className="flex flex-col items-start gap-2">
              <p className="text-sm font-medium">{t('permissionSets:confirmNeedsUsage')}</p>
              <Button variant="outline" onClick={() => void refetchUsage()}>
                {t('retry')}
              </Button>
            </div>
          )}
          {catalogueInDoubt && (
            <div className="flex flex-col items-start gap-2">
              <p className="text-sm font-medium">{t('permissionSets:catalogueUnknown')}</p>
              <Button variant="outline" onClick={refetchCatalogue}>
                {t('retry')}
              </Button>
            </div>
          )}
          {unheld && <p className="text-sm font-medium">{t('permissionSets:holdsUnheld')}</p>}
          {blockedAddition && (
            <p className="text-sm font-medium">{t('permissionSets:allBranchesNeeded')}</p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirming(false)}>
              {t('cancel')}
            </Button>
            <Button
              aria-disabled={!usageChecked || catalogueInDoubt || cannotSave}
              onClick={() => usageChecked && !catalogueInDoubt && !cannotSave && void save()}
            >
              {t('confirm')}
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}
