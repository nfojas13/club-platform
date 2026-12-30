import { renameOperatorSchema, validateForm } from '@club/ui-shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '../components/ui/button';
import { FormError, TextField } from '../components/ui/form';
import { useT } from '../i18n';
import { hasCode, isForbidden, outcomeUnknown, serverFields, useCommand, useSession } from './data';
import { StaleNotice, useFieldText, useProblemText, type Report } from './parts';

/** Changes a display name, for operators and members. A rename carries no idempotency key. */
export function RenameForm<T>({
  saved,
  version,
  text,
  send,
  reload,
  onSaved,
  report,
}: {
  /** The name on the record now. */
  saved: string;
  version: number;
  text: {
    label: string;
    submit: string;
    done: string;
    current: string;
    /** Where a page has several of these: names that say which. They must contain the visible text. */
    labelName?: string;
    submitName?: string;
  };
  send: (displayName: string) => Promise<T>;
  /** The name on the latest record, or undefined if it could not be had. */
  reload: () => Promise<string | undefined>;
  onSaved: (changed: T) => void;
  report: Report;
}) {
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
    const { displayName } = checked.data;
    const outcome = await run(JSON.stringify([version, displayName]), () => send(displayName));
    if (!outcome) return;
    if (outcome.ok) {
      setDraft(undefined);
      setReloaded(false);
      report({ text: text.done });
      return onSaved(outcome.value);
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
    if (latest === undefined) return setMessage(t('errors:network'));
    setDraft((old) => old && { ...old, base: latest });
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
      {reloaded && dirty && <p className="text-sm font-medium">{text.current}</p>}
      <FormError>{message ?? (code && t('errors:problem.validation_failed'))}</FormError>
      <TextField
        ref={input}
        readOnly={busy}
        label={text.label}
        aria-label={text.labelName}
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
      <Button
        type="submit"
        className="self-start"
        aria-label={busy ? undefined : text.submitName}
        aria-disabled={busy || stale || !dirty}
      >
        {busy ? t('saving') : text.submit}
      </Button>
    </form>
  );
}
