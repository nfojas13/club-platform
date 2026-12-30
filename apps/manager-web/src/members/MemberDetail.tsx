import { resetMemberPasswordSchema, statusReasonSchema } from '@club/ui-shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { useT } from '../i18n';
import { Page } from '../pages/pages';
import { useBranches, useSession } from '../shared/data';
import {
  ActionDialog,
  NoticeRegion,
  Section,
  useTime,
  type Notice,
  type Report,
} from '../shared/parts';
import { RenameForm } from '../shared/RenameForm';
import { memberKey, MEMBERS_KEY, useMayManageMembers, type Member } from './data';

export function MemberDetail() {
  const { memberId = '' } = useParams();
  // A new member in the address gets fresh forms.
  return <Detail key={memberId} id={memberId} />;
}

function Detail({ id }: { id: string }) {
  const { t } = useT();
  const { auth } = useSession();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const [notice, setNotice] = useState<Notice | undefined>(() =>
    (location.state as { created?: boolean } | null)?.created
      ? { text: t('members:created') }
      : undefined,
  );
  // The "added" message has been read: a reload or going back must not show it again.
  useEffect(() => {
    if (location.state) void navigate(location.pathname, { replace: true, state: null });
  }, [location, navigate]);
  const query = useQuery({
    queryKey: memberKey(id),
    queryFn: () =>
      auth.client.request('get', '/customers/{customerId}', { path: { customerId: id } }),
  });
  const member = query.data;

  const reload = async () => {
    const answer = await query.refetch();
    return answer.isError ? undefined : answer.data;
  };
  const accept = async (changed?: Member) => {
    // An older answer still on its way must not replace this one.
    await queryClient.cancelQueries({ queryKey: memberKey(id) });
    if (changed) queryClient.setQueryData(memberKey(id), changed);
    else void queryClient.invalidateQueries({ queryKey: memberKey(id) });
    void queryClient.invalidateQueries({ queryKey: [...MEMBERS_KEY, 'list'] });
  };

  return (
    <Page title={member?.displayName ?? t('members:title')}>
      <div className="mt-2 flex max-w-2xl flex-col gap-4">
        <Link to="/members" className="inline-flex min-h-11 items-center self-start underline">
          {t('back')}
        </Link>
        <NoticeRegion notice={notice} />
        {!member ? (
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
            <Record member={member} reload={reload} accept={accept} report={setNotice} />
          </>
        )}
      </div>
    </Page>
  );
}

function Record({
  member,
  reload,
  accept,
  report,
}: {
  member: Member;
  reload: () => Promise<Member | undefined>;
  accept: (member?: Member) => Promise<void>;
  report: Report;
}) {
  const { t } = useT();
  const { auth } = useSession();
  const time = useTime();
  const branches = useBranches();
  const [action, setAction] = useState<{ kind: 'status' | 'password'; status: Member['status'] }>();
  // Only members can be changed; the server answers 404 for a guest.
  const mayManage = useMayManageMembers() && member.kind === 'member';
  const name = member.displayName;
  const path = { customerId: member.id };
  const open = (kind: 'status' | 'password') => {
    report(undefined);
    setAction({ kind, status: member.status });
  };
  const close = () => setAction(undefined);
  const done = (text: string, changed?: Member) => {
    close();
    report({ text });
    void accept(changed);
  };
  const shared = {
    identity: member.username ? `${name} (${member.username})` : name,
    version: member.version,
    reload: async () => (await reload())?.version,
    current: t('members:currentStatus', { status: t(`members:${member.status}`) }),
    onClose: close,
    report,
  };
  const disabling = action?.status === 'active';
  // "Another branch" is only true once the list has arrived without it.
  const homeBranch =
    branches.data?.find((branch) => branch.id === member.homeBranchId)?.name ??
    (branches.data ? t('members:otherBranch') : branches.isError ? undefined : t('loading'));
  const facts = [
    ...(homeBranch === undefined ? [] : [[t('members:homeBranch'), homeBranch]]),
    [t('members:joined'), time(member.createdAt)],
    ...(member.consentAt ? [[t('members:consentRecorded'), time(member.consentAt)]] : []),
  ];

  return (
    <>
      <p>
        <span className="break-words">{member.username}</span>
        {' · '}
        <strong>{t(`members:${member.status}`)}</strong>
      </p>
      {member.mustChangePassword && (
        <p className="text-sm text-muted-foreground">{t('members:mustChangePassword')}</p>
      )}
      <Section title={t('members:details')}>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          {facts.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="min-w-0 break-words">{value}</dd>
            </div>
          ))}
        </dl>
        {mayManage && (
          <RenameForm
            saved={name}
            version={member.version}
            text={{
              label: t('members:displayName'),
              submit: t('members:saveName'),
              done: t('members:renamed'),
              current: t('members:currentName', { name }),
            }}
            send={(displayName) =>
              auth.client.request('patch', '/customers/{customerId}', {
                path,
                body: { version: member.version, displayName },
              })
            }
            reload={async () => (await reload())?.displayName}
            onSaved={(changed) => void accept(changed)}
            report={report}
          />
        )}
      </Section>
      {mayManage && (
        <div className="flex flex-wrap gap-2 border-t border-border pt-4">
          <Button variant="outline" onClick={() => open('status')}>
            {t(member.status === 'active' ? 'members:disable' : 'members:enable')}
          </Button>
          <Button variant="outline" onClick={() => open('password')}>
            {t('members:resetPassword')}
          </Button>
        </div>
      )}

      {mayManage && action?.kind === 'status' && (
        <ActionDialog<Member>
          {...shared}
          title={t(disabling ? 'members:disable' : 'members:enable')}
          body={t(disabling ? 'members:disableConfirm' : 'members:enableConfirm', { name })}
          confirm={t(disabling ? 'members:disable' : 'members:enable')}
          field={{ name: 'reason', label: t('reason'), schema: statusReasonSchema }}
          blocked={
            member.status === action.status
              ? undefined
              : t(
                  disabling
                    ? 'errors:problem.member_disabled'
                    : 'errors:problem.member_not_disabled',
                )
          }
          send={(reason, version, idempotencyKey) =>
            auth.client.request(
              'post',
              disabling ? '/customers/{customerId}/disable' : '/customers/{customerId}/enable',
              { path, body: { version, reason }, idempotencyKey },
            )
          }
          onDone={(changed) =>
            done(t(disabling ? 'members:disabledDone' : 'members:enabledDone'), changed)
          }
        />
      )}
      {mayManage && action?.kind === 'password' && (
        <ActionDialog<Member>
          {...shared}
          title={t('members:resetPassword')}
          body={t('members:resetPasswordConfirm', { name })}
          confirm={t('members:resetPassword')}
          field={{
            name: 'temporaryPassword',
            label: t('members:temporaryPassword'),
            hint: t('members:temporaryPasswordHint'),
            secret: true,
            account: member.username,
            schema: resetMemberPasswordSchema,
          }}
          send={(temporaryPassword, version, idempotencyKey) =>
            auth.client.request('post', '/customers/{customerId}/reset-password', {
              path,
              body: { version, temporaryPassword },
              idempotencyKey,
            })
          }
          onDone={(changed) =>
            done(
              // A disabled member had no session to end.
              t(
                changed?.status === 'disabled'
                  ? 'members:passwordResetDisabled'
                  : 'members:passwordReset',
              ),
              changed,
            )
          }
        />
      )}
    </>
  );
}
