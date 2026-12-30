import { useState } from 'react';
import {
  hasCode,
  isForbidden,
  outcomeUnknown,
  serverFields,
  useCommand,
  useSession,
} from '../shared/data';
import { useProblemText, type Report } from '../shared/parts';

type Values = Record<string, string | boolean>;

/**
 * A form that changes some fields of a versioned record. It keeps only what was typed, with the
 * saved value the typing started from, so another person's change to the same field is noticed and
 * nothing is overwritten unseen. The requests carry no idempotency key.
 */
export function useRecordForm<F extends Values>({
  saved,
  reload,
  report,
}: {
  /** The record now, as the form shows it. */
  saved: F;
  /** The latest record, or undefined if it could not be had. */
  reload: () => Promise<F | undefined>;
  report: Report;
}) {
  const { auth } = useSession();
  const problem = useProblemText();
  const { busy, run } = useCommand(auth);
  const [draft, setDraft] = useState<Partial<Record<keyof F, { base: unknown; value: unknown }>>>(
    {},
  );
  const [refused, setRefused] = useState(false);
  const [reloaded, setReloaded] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [message, setMessage] = useState<string>();

  const changed = (Object.keys(draft) as (keyof F)[]).filter(
    (key) => draft[key] && draft[key].value !== saved[key],
  );
  // An entry that now says what is saved is over: kept, it would come back after a later change
  // and overwrite it unseen.
  const settled = (Object.keys(draft) as (keyof F)[]).filter(
    (key) => draft[key]?.value === saved[key],
  );
  if (settled.length > 0) {
    const next = { ...draft };
    for (const key of settled) delete next[key];
    setDraft(next);
    if (changed.length === 0) {
      setRefused(false);
      setReloaded(false);
    }
  }
  const values = { ...saved };
  for (const key of changed) values[key] = draft[key]!.value as F[keyof F];
  const stale = refused || changed.some((key) => draft[key]!.base !== saved[key]);
  const dirty = changed.length > 0;

  function set<K extends keyof F>(key: K, value: F[K]) {
    report(undefined);
    setMessage(undefined);
    setErrors((old) => ({ ...old, [key]: undefined }));
    setDraft((old) => ({
      ...old,
      [key]: value === saved[key] ? undefined : { base: old[key]?.base ?? saved[key], value },
    }));
  }

  function reset() {
    setDraft({});
    setRefused(false);
    setReloaded(false);
    setErrors({});
    setMessage(undefined);
  }

  async function save<T>(send: () => Promise<T>, done: (answer: T) => void) {
    report(undefined);
    setMessage(undefined);
    const outcome = await run('record', send);
    if (!outcome) return;
    if (outcome.ok) {
      reset();
      return done(outcome.value);
    }
    const { error } = outcome;
    if (hasCode(error, 'stale_version')) return setRefused(true);
    setErrors(serverFields(error));
    if (isForbidden(error)) report({ text: problem(error), failed: true });
    else setMessage(problem(error));
    // What may be done has changed, or the change may have been made after all.
    if (isForbidden(error) || outcomeUnknown(error) || hasCode(error, 'station_retired')) {
      void reload();
    }
  }

  /** After a 409: take the latest record as the new starting point. What was typed stays. */
  async function refresh(failed: string) {
    const latest = await reload();
    if (latest === undefined) return setMessage(failed);
    setDraft((old) => {
      const next = { ...old };
      for (const key of Object.keys(next) as (keyof F)[]) {
        if (next[key]) next[key] = { ...next[key], base: latest[key] };
      }
      return next;
    });
    setRefused(false);
    setReloaded(true);
    setMessage(undefined);
  }

  return {
    values,
    changed,
    dirty,
    stale,
    reloaded: reloaded && dirty,
    busy,
    errors,
    setErrors,
    message,
    setMessage,
    set,
    reset,
    save,
    refresh,
  };
}
