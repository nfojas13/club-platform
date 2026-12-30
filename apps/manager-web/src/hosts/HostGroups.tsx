import { hostGroupNameSchema, validateForm } from '@club/ui-shared';
import { useRef, useState, type FormEvent } from 'react';
import { EmptyState, ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { FormError, TextField } from '../components/ui/form';
import { useT } from '../i18n';
import { hasCode, isForbidden, outcomeUnknown, useCommand, useSession } from '../shared/data';
import {
  ActionDialog,
  NoticeRegion,
  useFieldText,
  useProblemText,
  type Notice,
  type Report,
} from '../shared/parts';
import { RenameForm } from '../shared/RenameForm';
import { groupsKey, useAccept, useBranchMay, useHostGroups, type HostGroup } from './data';
import { HostsPage } from './HostsPage';

export function HostGroups() {
  return <HostsPage>{(branchId) => <Groups branchId={branchId} />}</HostsPage>;
}

function Groups({ branchId }: { branchId: string }) {
  const { t } = useT();
  const { manageHosts } = useBranchMay(branchId);
  const groups = useHostGroups(branchId);
  const [notice, setNotice] = useState<Notice>();

  return (
    <>
      <NoticeRegion notice={notice} />
      {manageHosts && <AddGroup branchId={branchId} report={setNotice} />}
      {groups.isError && <ErrorState error={groups.error} onRetry={() => void groups.refetch()} />}
      {!groups.data ? (
        !groups.isError && <LoadingState />
      ) : groups.data.length === 0 ? (
        <EmptyState>{t('hosts:noGroups')}</EmptyState>
      ) : (
        <ul className="flex flex-col gap-2">
          {groups.data.map((group) => (
            <li key={group.id} className="rounded-md border border-border p-3 break-words">
              {manageHosts ? (
                <Group
                  group={group}
                  reload={async () => {
                    const answer = await groups.refetch();
                    return answer.isError
                      ? undefined
                      : answer.data?.find((other) => other.id === group.id);
                  }}
                  report={setNotice}
                />
              ) : (
                <span className="font-semibold">{group.name}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function AddGroup({ branchId, report }: { branchId: string; report: Report }) {
  const { t } = useT();
  const { auth } = useSession();
  const accept = useAccept();
  const problem = useProblemText();
  const fieldMessage = useFieldText();
  const { busy, run } = useCommand(auth);
  const [name, setName] = useState('');
  const [code, setCode] = useState<string>();
  const [message, setMessage] = useState<string>();
  const input = useRef<HTMLInputElement>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setMessage(undefined);
    const checked = validateForm(hostGroupNameSchema, { name });
    setCode(checked.ok ? undefined : checked.errors.name);
    if (!checked.ok) return input.current?.focus();
    // Only now: a second press on the emptied form must not take the success message away.
    report(undefined);
    const body = checked.data;
    const outcome = await run(JSON.stringify(body), (idempotencyKey) =>
      auth.client.request('post', '/branches/{branchId}/host-groups', {
        path: { branchId },
        body,
        idempotencyKey,
      }),
    );
    if (!outcome) return;
    if (!outcome.ok) {
      const { error } = outcome;
      setMessage(problem(error, true));
      if (isForbidden(error) || outcomeUnknown(error) || hasCode(error, 'host_group_name_taken')) {
        void accept<HostGroup[]>(groupsKey(branchId), (old) => old);
      }
      return;
    }
    setName('');
    report({ text: t('hosts:groupAdded') });
    void accept<HostGroup[]>(groupsKey(branchId), (old) => [
      ...old.filter((other) => other.id !== outcome.value.id),
      outcome.value,
    ]);
  }

  return (
    <form
      method="post"
      noValidate
      onSubmit={(event) => void submit(event)}
      className="flex max-w-sm flex-col gap-3"
    >
      <FormError>{message}</FormError>
      <TextField
        ref={input}
        label={t('hosts:groupName')}
        autoComplete="off"
        required
        readOnly={busy}
        value={name}
        onChange={(event) => {
          setName(event.target.value);
          setCode(undefined);
          setMessage(undefined);
        }}
        error={fieldMessage(code)}
      />
      <Button type="submit" className="self-start" aria-disabled={busy}>
        {t(busy ? 'saving' : 'hosts:addGroup')}
      </Button>
    </form>
  );
}

function Group({
  group,
  reload,
  report,
}: {
  group: HostGroup;
  reload: () => Promise<HostGroup | undefined>;
  report: Report;
}) {
  const { t } = useT();
  const { auth } = useSession();
  const accept = useAccept();
  const [deleting, setDeleting] = useState(false);
  const path = { branchId: group.branchId, hostGroupId: group.id };
  const key = groupsKey(group.branchId);

  return (
    <div className="flex flex-col gap-2">
      <RenameForm<HostGroup>
        saved={group.name}
        version={group.version}
        text={{
          label: t('hosts:groupName'),
          submit: t('hosts:saveName'),
          done: t('hosts:groupRenamed'),
          current: t('hosts:currentName', { name: group.name }),
          labelName: t('hosts:groupNameNamed', { name: group.name }),
          submitName: t('hosts:saveNameNamed', { name: group.name }),
        }}
        send={(name) =>
          auth.client.request('patch', '/branches/{branchId}/host-groups/{hostGroupId}', {
            path,
            body: { version: group.version, name },
          })
        }
        reload={async () => (await reload())?.name}
        onSaved={(changed) =>
          void accept<HostGroup[]>(key, (old) =>
            old.map((other) => (other.id === changed.id ? changed : other)),
          )
        }
        report={report}
      />
      <Button
        variant="outline"
        className="self-start"
        aria-label={t('hosts:deleteGroupNamed', { name: group.name })}
        onClick={() => {
          report(undefined);
          setDeleting(true);
        }}
      >
        {t('hosts:deleteGroup')}
      </Button>
      {deleting && (
        <ActionDialog<never>
          title={t('hosts:deleteGroup')}
          identity={group.name}
          body={t('hosts:deleteGroupConfirm', { name: group.name })}
          confirm={t('hosts:deleteGroup')}
          repeatable={false}
          version={group.version}
          reload={async () => (await reload())?.version}
          send={async (_value, version) => {
            await auth.client.request('delete', '/branches/{branchId}/host-groups/{hostGroupId}', {
              path,
              query: { version },
            });
            return undefined;
          }}
          onDone={() => {
            report({ text: t('hosts:groupDeleted') });
            void accept<HostGroup[]>(key, (old) => old.filter((other) => other.id !== group.id));
          }}
          onClose={() => setDeleting(false)}
          report={report}
        />
      )}
    </div>
  );
}
