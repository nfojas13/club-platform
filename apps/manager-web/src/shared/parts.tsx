import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { validateForm, formatDateTime } from '@club/ui-shared';
import { failureText, fieldText } from '../auth/messages';
import { Button } from '../components/ui/button';
import { Checkbox, FormError, TextField } from '../components/ui/form';
import { Modal } from '../components/ui/modal';
import { useT } from '../i18n';
import { usePreferences } from '../preferences/context';
import {
  hasCode,
  isForbidden,
  outcomeUnknown,
  problemText,
  serverFields,
  useCommand,
  useSession,
  type Operator,
} from './data';

export interface Notice {
  readonly text: string;
  readonly failed?: boolean;
}
export type Report = (notice: Notice | undefined) => void;

export function useProblemText() {
  const { t } = useT();
  return (error: unknown, repeatable?: boolean) =>
    problemText(t, error, (other) => failureText(t, other), repeatable);
}

export function useFieldText() {
  const { t } = useT();
  return (code: string | undefined) =>
    code === 'username_taken' ? t('errors:problem.username_taken') : fieldText(t, code);
}

export function useTime() {
  const { language } = usePreferences();
  const { me } = useSession();
  return (value: string) => formatDateTime(value, { language, timeZone: me.organization.timeZone });
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-3 border-t border-border pt-4">
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
    </section>
  );
}

/** Success is announced politely, a failure at once. Both regions are always in the page. */
export function NoticeRegion({ notice }: { notice: Notice | undefined }) {
  return (
    <>
      <p role="status" className="text-sm font-medium">
        {notice && !notice.failed && notice.text}
      </p>
      <FormError>{notice?.failed && notice.text}</FormError>
    </>
  );
}

/** A 409: what was typed stays, and nothing is sent again until the latest record is loaded. */
export function StaleNotice({ onReload }: { onReload: () => void }) {
  const { t } = useT();
  return (
    <div
      role="alert"
      className="flex flex-col items-start gap-2 rounded-md bg-warning p-3 text-sm text-warning-foreground"
    >
      <p className="font-semibold">{t('staleTitle')}</p>
      <p>{t('staleBody')}</p>
      <Button variant="outline" className="text-foreground" onClick={onReload}>
        {t('reload')}
      </Button>
    </div>
  );
}

interface Field {
  name: 'reason' | 'temporaryPassword';
  label: string;
  /** May be left empty. */
  optional?: boolean;
  secret?: boolean;
  hint?: string;
  /** Whose password it is, so that a password manager does not file it as the operator's own. */
  account?: string | undefined;
  schema: Parameters<typeof validateForm<Record<string, string>>>[0];
}

/** A change that needs a confirmation, with at most one thing to type. */
export function ActionDialog<T = Operator>({
  title,
  identity,
  repeatable = true,
  body,
  confirm,
  field,
  version,
  reload,
  current,
  blocked,
  children,
  selection,
  check,
  send,
  onDone,
  onClose,
  report,
}: {
  title: string;
  /** Whom it is about: display name and username. */
  identity: string;
  /** False for a route without an idempotency key. */
  repeatable?: boolean;
  body: string;
  confirm: string;
  field?: Field;
  /** The record's version now; the one at opening is sent until the operator reloads. */
  version: number;
  reload: () => Promise<number | undefined>;
  /** What the record says, shown after a reload. */
  current?: string;
  /** Why the action no longer applies. */
  blocked?: string | undefined;
  /** Further choices, shown above the buttons. */
  children?: ReactNode;
  /** What they choose: a different choice is a different request, with its own key. */
  selection?: string;
  /** False keeps the request from being sent, while a choice is missing. */
  check?: () => boolean;
  send: (value: string, version: number, idempotencyKey: string) => Promise<T | undefined>;
  onDone: (changed: T | undefined) => void;
  onClose: () => void;
  report: Report;
}) {
  const { t } = useT();
  const { auth } = useSession();
  const problem = useProblemText();
  const fieldMessage = useFieldText();
  const { busy, run } = useCommand(auth);
  const [base, setBase] = useState(version);
  const [value, setValue] = useState('');
  const [show, setShow] = useState(false);
  const [code, setCode] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [stale, setStale] = useState(false);
  const [reloaded, setReloaded] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // Rises with each refused value, so that focus returns to the field once its error is shown.
  const [refusals, setRefusals] = useState(0);
  useEffect(() => {
    if (refusals > 0) input.current?.focus();
  }, [refusals]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (stale || blocked || (check && !check())) return;
    setMessage(undefined);
    let typed = value;
    if (field) {
      const checked = validateForm(field.schema, { [field.name]: value });
      setCode(checked.ok ? undefined : checked.errors[field.name]);
      if (!checked.ok) return setRefusals((count) => count + 1);
      typed = checked.data[field.name] ?? '';
    }
    const outcome = await run(JSON.stringify([base, typed, selection]), (key) =>
      send(typed, base, key),
    );
    if (!outcome) return;
    if (outcome.ok) return onDone(outcome.value);
    const { error } = outcome;
    if (hasCode(error, 'stale_version')) return setStale(true);
    const text = problem(error, repeatable);
    // Without a key a repeat would be done again: look at the record first.
    if (!repeatable && outcomeUnknown(error)) void reload();
    if (isForbidden(error)) {
      report({ text, failed: true });
      // What may be done has changed: the record says so.
      void reload();
      return onClose();
    }
    if (
      [
        'operator_already_disabled',
        'operator_not_disabled',
        'branch_already_archived',
        'member_disabled',
        'member_not_disabled',
        'device_blocked',
        'device_removed',
        'station_has_no_pc',
        'station_retired',
      ].some((other) => hasCode(error, other))
    ) {
      await reload();
    }
    const refused = field && serverFields(error)[field.name];
    setCode(refused);
    if (refused) setRefusals((count) => count + 1);
    setMessage(text);
  }

  async function refresh() {
    const latest = await reload();
    if (latest === undefined) return setMessage(t('errors:network'));
    setBase(latest);
    setStale(false);
    setReloaded(true);
    setMessage(undefined);
  }

  return (
    <Modal
      title={title}
      description={
        <>
          <p className="font-semibold">{identity}</p>
          <p>{body}</p>
        </>
      }
      onClose={() => !busy && onClose()}
    >
      <form
        method="post"
        noValidate
        onSubmit={(event) => void submit(event)}
        className="flex flex-col gap-4"
      >
        {stale && <StaleNotice onReload={() => void refresh()} />}
        {reloaded && current && <p className="text-sm font-medium">{current}</p>}
        <FormError>
          {blocked ?? message ?? (code && t('errors:problem.validation_failed'))}
        </FormError>
        {field?.account && (
          <input
            type="text"
            name="username"
            autoComplete="username"
            value={field.account}
            readOnly
            hidden
          />
        )}
        {field && (
          <TextField
            ref={input}
            label={field.label}
            name={field.name}
            type={field.secret && !show ? 'password' : 'text'}
            autoComplete={field.secret ? 'new-password' : 'off'}
            {...(field.secret
              ? { spellCheck: false, autoCapitalize: 'none', autoCorrect: 'off' }
              : {})}
            required={!field.optional}
            hint={field.hint}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            error={fieldMessage(code)}
          />
        )}
        {field?.secret && (
          <Checkbox label={t('operators:showPassword')} checked={show} onChange={setShow} />
        )}
        {children}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" aria-disabled={busy} onClick={() => !busy && onClose()}>
            {t('cancel')}
          </Button>
          <Button type="submit" aria-disabled={busy || stale || Boolean(blocked)}>
            {busy ? t('saving') : confirm}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
