import {
  allBranchesOnly,
  assignmentKey,
  assignmentsKey,
  selectableBranches,
  type AssignmentChoice,
} from '@club/ui-shared';
import { useEffect, useRef, useState } from 'react';
import { ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { FormError } from '../components/ui/form';
import { Modal } from '../components/ui/modal';
import { SelectField } from '../components/ui/select-field';
import { useT } from '../i18n';
import {
  hasCode,
  isForbidden,
  useBranches,
  useCommand,
  usePermissionSets,
  useSession,
  type PermissionSet,
} from '../shared/data';
import type { RecordProps } from './OperatorDetail';
import { StaleNotice, useProblemText } from '../shared/parts';

/** The server takes at most this many. */
const MAX_ASSIGNMENTS = 100;

const choice = ({ permissionSetId, branchId }: AssignmentChoice): AssignmentChoice => ({
  permissionSetId,
  ...(branchId === undefined ? {} : { branchId }),
});

/**
 * Whether the server would let this operator give or take away the set there; no branch means all
 * branches. It only hides choices, and hides nothing where the server does not say.
 */
function mayGrant(set: PermissionSet | undefined, branchId?: string): boolean {
  const access = set?.callerAccess;
  if (!access || access.grantAllBranches) return true;
  return branchId !== undefined && access.grantBranchIds.includes(branchId);
}

/** Stands for "nothing chosen yet"; the empty value is "All branches". */
const NO_BRANCH = 'choose';

/** What the operator of this screen asked for, not the list it gave at the time. */
interface Draft {
  /** The saved list the editing started from, so another person's change is noticed. */
  base: string;
  added: AssignmentChoice[];
  removed: string[];
}

/** The server replaces the whole list: it is sent as the latest saved one with the edits applied. */
export function AccessEditor({ operator, reload, accept, report }: RecordProps) {
  const { t } = useT();
  const { auth, me, canManage } = useSession();
  const sets = usePermissionSets();
  const branches = useBranches();
  const problem = useProblemText();
  const { busy, run } = useCommand(auth);
  const [draft, setDraft] = useState<Draft>();
  const [refused, setRefused] = useState(false);
  const [reloaded, setReloaded] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<string>();
  const [setId, setSetId] = useState('');
  const [branchId, setBranchId] = useState(NO_BRANCH);
  // Where focus goes once the button that had it has gone.
  const [focusRow, setFocusRow] = useState<{ index: number }>();
  const editedList = useRef<HTMLDivElement>(null);
  const setSelect = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (!focusRow) return;
    const buttons = editedList.current?.querySelectorAll('button') ?? [];
    (buttons[Math.min(focusRow.index, buttons.length - 1)] ?? setSelect.current)?.focus();
  }, [focusRow]);

  const editable =
    canManage && operator.id !== me.id && (operator.callerAccess?.replaceAssignments ?? true);
  const saved = operator.assignments.map(choice);
  const savedKey = assignmentsKey(saved);
  const savedKeys = new Set(saved.map(assignmentKey));
  const dropped = new Set(draft?.removed);
  const additions = (draft?.added ?? []).filter((row) => !savedKeys.has(assignmentKey(row)));
  const removals = saved.filter((row) => dropped.has(assignmentKey(row)));
  const rows = [...saved.filter((row) => !dropped.has(assignmentKey(row))), ...additions];
  const dirty = additions.length > 0 || removals.length > 0;
  const stale = refused || (dirty && draft?.base !== savedKey);
  // Edits that change nothing are forgotten, also when it is the server's list that caught up.
  if (draft && !dirty) {
    setDraft(undefined);
    setRefused(false);
    setReloaded(false);
  }
  // A confirmation belongs to the list it showed, and does not come back by itself.
  if (confirming && (stale || !dirty)) setConfirming(false);

  if (sets.isError && !sets.data) {
    return <ErrorState error={sets.error} onRetry={() => void sets.refetch()} />;
  }
  if (branches.isError && !branches.data) {
    return <ErrorState error={branches.error} onRetry={() => void branches.refetch()} />;
  }
  if (!sets.data || !branches.data) return <LoadingState />;
  const allSets = sets.data;
  const allBranches = branches.data;

  const setName = (row: AssignmentChoice) =>
    allSets.find((set) => set.id === row.permissionSetId)?.name ?? t('operators:unknownSet');
  const branchName = (row: AssignmentChoice) => {
    if (row.branchId === undefined) return t('operators:allBranches');
    const branch = allBranches.find((other) => other.id === row.branchId);
    if (!branch) return t('operators:unknownBranch');
    return branch.status === 'active'
      ? branch.name
      : t('operators:archivedBranch', { name: branch.name });
  };

  // Sets that may be given for all branches or for at least one.
  const offeredSets = allSets.filter(
    ({ callerAccess }) =>
      !callerAccess || callerAccess.grantAllBranches || callerAccess.grantBranchIds.length > 0,
  );
  const chosen = offeredSets.find((set) => set.id === setId);
  const wholeOnly = chosen !== undefined && allBranchesOnly(chosen);
  const offeredBranches = wholeOnly
    ? []
    : selectableBranches(allBranches).filter((branch) => mayGrant(chosen, branch.id));
  const offersAll = mayGrant(chosen);
  const unavailable =
    branchId === ''
      ? !offersAll
      : branchId !== NO_BRANCH && !offeredBranches.some((branch) => branch.id === branchId);
  const branchChoice = unavailable ? NO_BRANCH : branchId;
  const mayRemove = (row: AssignmentChoice) =>
    !savedKeys.has(assignmentKey(row)) ||
    mayGrant(
      allSets.find((set) => set.id === row.permissionSetId),
      row.branchId,
    );
  const candidate =
    chosen === undefined || branchChoice === NO_BRANCH
      ? undefined
      : choice({
          permissionSetId: setId,
          ...(branchChoice === '' ? {} : { branchId: branchChoice }),
        });
  const duplicate =
    candidate !== undefined && rows.some((row) => assignmentKey(row) === assignmentKey(candidate));
  const full = rows.length >= MAX_ASSIGNMENTS;
  const cannotAdd = busy || !candidate || duplicate || full;
  const cannotSave = busy || stale || !dirty || rows.length > MAX_ASSIGNMENTS;

  const edit = (row: AssignmentChoice, wanted: boolean) => {
    report(undefined);
    setMessage(undefined);
    const key = assignmentKey(row);
    const added = (draft?.added ?? []).filter((other) => assignmentKey(other) !== key);
    const removed = (draft?.removed ?? []).filter((other) => other !== key);
    if (wanted && !savedKeys.has(key)) added.push(row);
    if (!wanted && savedKeys.has(key)) removed.push(key);
    setDraft({ base: draft && dirty ? draft.base : savedKey, added, removed });
  };
  const discard = () => {
    setDraft(undefined);
    setRefused(false);
    setReloaded(false);
    setMessage(undefined);
  };

  async function save() {
    setConfirming(false);
    report(undefined);
    setMessage(undefined);
    const body = { version: operator.version, assignments: rows };
    const outcome = await run(JSON.stringify(body), () =>
      auth.client.request('put', '/operators/{operatorId}/assignments', {
        path: { operatorId: operator.id },
        body,
      }),
    );
    if (!outcome) return;
    if (outcome.ok) {
      discard();
      report({ text: t('operators:accessSaved') });
      return void accept(outcome.value);
    }
    const { error } = outcome;
    if (hasCode(error, 'stale_version')) return setRefused(true);
    if (isForbidden(error)) {
      report({ text: problem(error), failed: true });
      // What may be given has changed.
      void sets.refetch();
      return void reload();
    }
    if (hasCode(error, 'validation_failed')) {
      void sets.refetch();
      void branches.refetch();
      return setMessage(t('operators:choiceGone'));
    }
    setMessage(problem(error));
    // Perhaps it was saved: the server's list tells.
    void reload();
  }

  async function refresh() {
    const latest = await reload();
    if (!latest) return setMessage(t('errors:network'));
    const base = assignmentsKey(latest.assignments.map(choice));
    setDraft((old) => old && { ...old, base });
    setRefused(false);
    setReloaded(true);
    setMessage(undefined);
    void sets.refetch();
    void branches.refetch();
  }

  const list = (items: AssignmentChoice[], removable = false) =>
    items.length === 0 ? (
      <p className="text-muted-foreground">{t('operators:noAccess')}</p>
    ) : (
      <ul className="flex flex-col gap-2">
        {items.map((row, index) => (
          <li
            key={assignmentKey(row)}
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3"
          >
            <span className="min-w-0 break-words">
              <strong>{setName(row)}</strong> · {branchName(row)}
            </span>
            {removable && mayRemove(row) && (
              <Button
                variant="outline"
                aria-disabled={busy}
                aria-label={t('operators:removeNamed', {
                  set: setName(row),
                  branch: branchName(row),
                })}
                onClick={() => {
                  if (busy) return;
                  edit(row, false);
                  setFocusRow({ index });
                }}
              >
                {t('operators:removeAssignment')}
              </Button>
            )}
          </li>
        ))}
      </ul>
    );

  if (!editable) return list(saved);

  return (
    <div className="flex flex-col gap-3">
      {stale && <StaleNotice onReload={() => void refresh()} />}
      {reloaded && dirty && (
        <div className="flex flex-col gap-2 rounded-md bg-muted p-3 text-sm">
          <p className="font-semibold">{t('operators:currentAccess')}</p>
          {list(saved)}
          <p className="font-semibold">{t('operators:yourChanges')}</p>
        </div>
      )}
      <FormError>{message}</FormError>
      <div ref={editedList}>{list(rows, true)}</div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <SelectField
          ref={setSelect}
          label={t('operators:permissionSet')}
          value={setId}
          onChange={(event) => setSetId(event.target.value)}
        >
          <option value="">-</option>
          {offeredSets.map((set) => (
            <option key={set.id} value={set.id}>
              {set.name}
            </option>
          ))}
        </SelectField>
        <SelectField
          label={t('operators:branch')}
          value={branchChoice}
          onChange={(event) => setBranchId(event.target.value)}
        >
          <option value={NO_BRANCH}>{t('operators:chooseBranch')}</option>
          {offersAll && <option value="">{t('operators:allBranches')}</option>}
          {offeredBranches.map((branch) => (
            <option key={branch.id} value={branch.id}>
              {branch.name}
            </option>
          ))}
        </SelectField>
        <Button
          variant="outline"
          aria-disabled={cannotAdd}
          onClick={() => {
            if (cannotAdd) return;
            edit(candidate, true);
            setSetId('');
            setBranchId(NO_BRANCH);
          }}
        >
          {t('operators:addAssignment')}
        </Button>
      </div>
      {wholeOnly && <p className="text-sm">{t('operators:allBranchesOnly')}</p>}
      {duplicate && <p className="text-sm">{t('operators:alreadyAssigned')}</p>}
      {full && <p className="text-sm">{t('operators:accessLimit', { max: MAX_ASSIGNMENTS })}</p>}
      {dirty && <p className="text-sm font-medium">{t('operators:unsaved')}</p>}
      <div className="flex flex-wrap gap-2">
        <Button aria-disabled={cannotSave} onClick={() => !cannotSave && setConfirming(true)}>
          {t(busy ? 'saving' : 'operators:saveAccess')}
        </Button>
        {dirty && (
          <Button
            variant="outline"
            aria-disabled={busy}
            onClick={() => {
              if (busy) return;
              // After a refusal the list on the screen is old.
              if (refused) void reload();
              discard();
              setFocusRow({ index: 0 });
            }}
          >
            {t('operators:discard')}
          </Button>
        )}
      </div>
      {confirming && !stale && (
        <Modal
          title={t('operators:saveAccess')}
          description={
            <>
              <p className="font-semibold">
                {operator.displayName} ({operator.username})
              </p>
              <p>
                {t(
                  removals.length === 0
                    ? 'operators:addConfirm'
                    : additions.length === 0
                      ? 'operators:removeConfirm'
                      : 'operators:changeConfirm',
                  { name: operator.displayName },
                )}
              </p>
            </>
          }
          onClose={() => setConfirming(false)}
        >
          {additions.length > 0 && (
            <>
              <p className="text-sm font-semibold">{t('operators:adding')}</p>
              {list(additions)}
            </>
          )}
          {removals.length > 0 && (
            <>
              <p className="text-sm font-semibold">{t('operators:removing')}</p>
              {list(removals)}
            </>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirming(false)}>
              {t('cancel')}
            </Button>
            <Button onClick={() => void save()}>{t('confirm')}</Button>
          </div>
        </Modal>
      )}
    </div>
  );
}
