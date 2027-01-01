// What staff do from a seat of the live map (P2-26). The map changes only by its own events: nothing
// here pretends that an action has happened.
import {
  can,
  commandMessageSchema,
  commandOutcome,
  needsConfirmation,
  seatActions,
  validateForm,
  type components,
  type ConfirmedSeatAction,
  type SeatAction,
} from '@club/ui-shared';
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { FormError, TextArea, TextField } from '../components/ui/form';
import { Modal } from '../components/ui/modal';
import { useT } from '../i18n';
import { MEMBERS_KEY } from '../members/data';
import { hasCode, serverFields, useCommand, useSession } from '../shared/data';
import { NoticeRegion, useFieldText, useProblemText, type Notice } from '../shared/parts';
import { usePcSettings } from './data';

type LiveStation = components['schemas']['LiveStation'];
type CommandType = components['schemas']['StationCommandType'];

/** The list of members is short on purpose: the operator searches. */
const MEMBERS_SHOWN = 20;

type View =
  | { name: 'menu'; from?: SeatAction }
  | { name: 'signIn' }
  /** `sessionId`: who was at the seat when the operator started to write, or was asked. */
  | { name: 'message'; sessionId: string | undefined }
  | { name: 'confirm'; action: ConfirmedSeatAction; sessionId: string | undefined };

export function SeatActions({
  branchId,
  station,
  warning,
  reload,
  onClose,
}: {
  branchId: string;
  /** Undefined once the seat has left the map. */
  station: LiveStation | undefined;
  /** Why the map may be out of date. */
  warning: string | undefined;
  reload: () => void;
  onClose: () => void;
}) {
  const { t } = useT();
  const { auth, me } = useSession();
  const problem = useProblemText();
  const fieldMessage = useFieldText();
  const { busy, run } = useCommand(auth);
  const settings = usePcSettings(branchId);
  const [view, setView] = useState<View>({ name: 'menu' });
  const [notice, setNotice] = useState<Notice>();
  const [message, setMessage] = useState('');
  const [fieldCode, setFieldCode] = useState<string>();

  const mayFindMembers = can(me.permissions, 'customers.view', 'any-branch');
  const may = {
    sessions: can(me.permissions, 'sessions.manage', { branchId }),
    control: can(me.permissions, 'hosts.control', { branchId }),
    // If the setting cannot be read, the sign-in view says so.
    signIn: mayFindMembers || settings.isError || !!settings.data?.guestSignInEnabled,
  };
  const actions = station ? seatActions(station, may) : [];
  const path = { branchId };
  const seatPath = { branchId, stationId: station?.stationId ?? '' };

  function go(next: View) {
    setNotice(undefined);
    setFieldCode(undefined);
    setView(next);
  }

  /** One request at a time. The same one again, after a failure, repeats its key. */
  async function act<T>(
    from: SeatAction,
    request: readonly unknown[],
    send: (idempotencyKey: string) => Promise<T>,
    done: (answer: T) => Notice,
  ) {
    if (busy) return;
    setNotice(undefined);
    setFieldCode(undefined);
    const outcome = await run(JSON.stringify([from, ...request]), send);
    if (!outcome) return;
    if (outcome.ok) {
      setView({ name: 'menu', from });
      if (from === 'message') setMessage('');
      return setNotice(done(outcome.value));
    }
    const { error } = outcome;
    // The seat is not as the screen had it: read the map again.
    if (hasCode(error, 'stale_version')) reload();
    const refused = from === 'message' ? serverFields(error).message : undefined;
    setFieldCode(refused);
    setNotice({ text: problem(error, true), failed: true });
  }

  /** `sessionId`: whom the operator meant. Anyone else, or another lock state, gets a new key. */
  function command(type: CommandType, sessionId: string | undefined, text?: string) {
    const locking = type === 'lock' || type === 'unlock';
    void act(
      type,
      [text, sessionId, ...(locking ? [station?.version, station?.staffLocked] : [])],
      (idempotencyKey) =>
        auth.client.request('post', '/branches/{branchId}/stations/{stationId}/commands', {
          path: seatPath,
          body: { type, ...(text === undefined ? {} : { message: text }) },
          idempotencyKey,
        }),
      (answer) => {
        const { key, failed } = commandOutcome(answer);
        return { text: t(key), failed };
      },
    );
  }

  function signIn(customerId?: string) {
    const body = customerId ? { kind: 'member' as const, customerId } : { kind: 'guest' as const };
    void act(
      'signIn',
      [body],
      (idempotencyKey) =>
        auth.client.request('post', '/branches/{branchId}/stations/{stationId}/sessions', {
          path: seatPath,
          body,
          idempotencyKey,
        }),
      // A repeated request is answered with the session as it is now.
      (session) =>
        session.status === 'ended'
          ? { text: t('hosts:action.ended'), failed: true }
          : { text: t('hosts:action.signedIn') },
    );
  }

  function confirmed(action: ConfirmedSeatAction, sessionId: string | undefined) {
    if (!station) return;
    if (action === 'restart' || action === 'shutdown') return command(action, sessionId);
    if (action === 'signOut') {
      const { session } = station;
      if (!session) return;
      void act(
        action,
        [session.id, session.version],
        (idempotencyKey) =>
          auth.client.request('post', '/branches/{branchId}/sessions/{playSessionId}/end', {
            path: { ...path, playSessionId: session.id },
            body: { version: session.version },
            idempotencyKey,
          }),
        () => ({ text: t('hosts:action.signedOut') }),
      );
      return;
    }
    const serviceState = action === 'maintenanceOn' ? 'maintenance' : 'in_service';
    void act(
      action,
      [station.version],
      (idempotencyKey) =>
        auth.client.request('post', '/branches/{branchId}/stations/{stationId}/service-state', {
          path: seatPath,
          body: { version: station.version, serviceState },
          idempotencyKey,
        }),
      () => ({
        text: t(
          action === 'maintenanceOn'
            ? 'hosts:action.maintenanceStarted'
            : 'hosts:action.maintenanceEnded',
        ),
      }),
    );
  }

  function choose(action: SeatAction) {
    if (busy) return;
    if (needsConfirmation(action)) {
      return go({ name: 'confirm', action, sessionId: station?.session?.id });
    }
    if (action === 'signIn') return go({ name: action });
    if (action === 'message') return go({ name: action, sessionId: station?.session?.id });
    command(action, station?.session?.id);
  }

  /** Somebody has come to the seat since the operator meant what is about to be sent. */
  const replaced = (sessionId: string | undefined) =>
    !busy && !!station?.session && station.session.id !== sessionId;
  // Sign-out is about one session, which may be over: then there is nothing left to repeat.
  const ended =
    !busy && view.name === 'confirm' && view.action === 'signOut' && !!station && !station.session;

  function sendMessage(event: FormEvent) {
    event.preventDefault();
    if (busy || view.name !== 'message' || replaced(view.sessionId)) return;
    const checked = validateForm(commandMessageSchema, { message });
    setFieldCode(checked.ok ? undefined : checked.errors.message);
    if (checked.ok) command('message', view.sessionId, checked.data.message);
  }

  const back = (from: SeatAction) => (
    <Button
      variant="outline"
      aria-disabled={busy}
      onClick={() => !busy && go({ name: 'menu', from })}
    >
      {t('back')}
    </Button>
  );

  function body() {
    if (!station) return <p role="status">{t('hosts:seatGone')}</p>;
    // A permission taken away meanwhile closes its view.
    const current =
      view.name === 'menu' ||
      (view.name === 'signIn' || (view.name === 'confirm' && view.action === 'signOut')
        ? may.sessions
        : may.control);

    if (view.name === 'signIn' && current) {
      return (
        <>
          {settings.data?.guestSignInEnabled && (
            <Button autoFocus={!mayFindMembers} aria-disabled={busy} onClick={() => signIn()}>
              {t('hosts:action.signInGuest')}
            </Button>
          )}
          {settings.isError && (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-sm font-medium">
              <p>{t('hosts:action.guestCheckFailed')}</p>
              <Button variant="outline" onClick={() => void settings.refetch()}>
                {t('retry')}
              </Button>
            </div>
          )}
          {mayFindMembers && <MemberPicker busy={busy} onPick={signIn} />}
          <div className="flex justify-end">{back('signIn')}</div>
        </>
      );
    }
    if (view.name === 'message' && current) {
      return (
        <form method="post" noValidate onSubmit={sendMessage} className="flex flex-col gap-3">
          {replaced(view.sessionId) && <FormError>{t('hosts:action.changed')}</FormError>}
          <TextArea
            autoFocus
            label={t('hosts:action.messageText')}
            name="message"
            readOnly={busy}
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            error={
              fieldCode === 'invalid_format' || fieldCode === 'invalid_value'
                ? t('hosts:action.messageCharacters')
                : fieldMessage(fieldCode)
            }
          />
          <div className="flex flex-wrap justify-end gap-2">
            {back('message')}
            <Button type="submit" aria-disabled={busy || replaced(view.sessionId)}>
              {busy ? t('saving') : t('hosts:action.send')}
            </Button>
          </div>
        </form>
      );
    }
    if (view.name === 'confirm' && current) {
      const { action, sessionId } = view;
      const name = station.session?.displayName;
      const restarts = action === 'restart' || action === 'shutdown';
      // A restart must not take out someone who came since; a sign-out is about one session.
      const changed = (restarts || action === 'signOut') && replaced(sessionId);
      // Nor is anyone restarted on the word of a map that may be out of date.
      const held = changed || ended || (restarts && warning !== undefined);
      const question =
        restarts && !name
          ? t(`hosts:action.confirm.${action}Free`)
          : t(`hosts:action.confirm.${action}`, { name: name ?? '' });
      return (
        <>
          {changed || ended ? (
            <FormError>{t(changed ? 'hosts:action.changed' : 'hosts:action.ended')}</FormError>
          ) : (
            <p className="break-words">{question}</p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              autoFocus
              variant="outline"
              aria-disabled={busy}
              onClick={() => !busy && go({ name: 'menu', from: action })}
            >
              {t('cancel')}
            </Button>
            <Button
              aria-disabled={busy || held}
              onClick={() => !held && confirmed(action, sessionId)}
            >
              {busy ? t('saving') : t(`hosts:action.${action}`)}
            </Button>
          </div>
        </>
      );
    }
    const from = view.name === 'menu' ? view.from : undefined;
    return actions.length === 0 ? (
      <p>{t('hosts:action.none')}</p>
    ) : (
      <div
        role="group"
        aria-label={t('hosts:action.actionsFor')}
        className="grid grid-cols-2 gap-2"
      >
        {actions.map((action) => (
          <Button
            key={action}
            autoFocus={action === from}
            variant="outline"
            className="text-center"
            aria-disabled={busy}
            onClick={() => choose(action)}
          >
            {t(`hosts:action.${action}`)}
          </Button>
        ))}
      </div>
    );
  }

  const session = station?.session;
  return (
    <Modal
      title={
        station
          ? `${t('hosts:seat', { number: station.number })}: ${station.name}`
          : t('hosts:action.actionsFor')
      }
      description={
        station && (
          <p>
            {t(`hosts:map.status.${station.status}`)}
            {session &&
              ` · ${
                session.customerKind === 'guest'
                  ? t('hosts:map.guest', { name: session.displayName })
                  : session.displayName
              }`}
          </p>
        )
      }
      onClose={() => !busy && onClose()}
    >
      {warning && (
        <p className="rounded-md bg-warning px-3 py-2 text-sm font-medium text-warning-foreground">
          {warning}
        </p>
      )}
      <NoticeRegion notice={ended ? undefined : notice} />
      {body()}
      <Button variant="ghost" aria-disabled={busy} onClick={() => !busy && onClose()}>
        {t('close')}
      </Button>
    </Modal>
  );
}

function MemberPicker({ busy, onPick }: { busy: boolean; onPick: (customerId: string) => void }) {
  const { t } = useT();
  const { auth } = useSession();
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  const list = useQuery({
    queryKey: [...MEMBERS_KEY, 'seat', q],
    queryFn: () =>
      auth.client.request('get', '/customers', {
        query: { status: 'active', limit: MEMBERS_SHOWN, ...(q === '' ? {} : { q }) },
      }),
  });

  function search(event: FormEvent) {
    event.preventDefault();
    const next = typed.trim();
    if (next === q) void list.refetch();
    else setQ(next);
  }

  return (
    <section aria-label={t('hosts:action.findMember')} className="flex flex-col gap-2">
      <form role="search" onSubmit={search} className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1">
          <TextField
            autoFocus
            label={t('hosts:action.searchMembers')}
            type="search"
            autoComplete="off"
            maxLength={100}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
        </div>
        <Button type="submit" variant="outline">
          {t('search')}
        </Button>
      </form>
      {list.isPending ? (
        <LoadingState />
      ) : list.isError ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.items.length === 0 ? (
        <p role="status">{t('noResults')}</p>
      ) : (
        <>
          <ul className="flex max-h-60 flex-col gap-2 overflow-y-auto">
            {list.data.items.map((member) => (
              <li key={member.id}>
                <Button
                  variant="outline"
                  className="w-full flex-col items-start gap-0 py-1 text-left break-all"
                  aria-label={`${t('hosts:action.signInMember', { name: member.displayName })} (${member.username})`}
                  aria-disabled={busy}
                  onClick={() => onPick(member.id)}
                >
                  <span className="font-semibold">{member.displayName}</span>
                  <span className="text-muted-foreground">{member.username}</span>
                </Button>
              </li>
            ))}
          </ul>
          {list.data.page.nextCursor && (
            <p className="text-sm text-muted-foreground">{t('hosts:action.moreMembers')}</p>
          )}
        </>
      )}
    </section>
  );
}
