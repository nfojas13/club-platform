import {
  can,
  localeChoices,
  organizationSchema,
  timeZoneChoices,
  validateForm,
  webIdleSignOutSchema,
} from '@club/ui-shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { FormError, TextField } from '../components/ui/form';
import { Modal } from '../components/ui/modal';
import { SelectField } from '../components/ui/select-field';
import { useT } from '../i18n';
import { hasCode, isForbidden, serverFields, useCommand, useSession } from '../shared/data';
import {
  NoticeRegion,
  StaleNotice,
  useFieldText,
  useProblemText,
  type Report,
} from '../shared/parts';
import { Page } from '../pages/pages';
import { useTracked } from '../permissionSets/data';
import {
  ORGANIZATION_KEY,
  useNotice,
  useOrganization,
  useTimeZones,
  type Organization,
} from './data';

export function OrganizationPage() {
  const { t } = useT();
  const { me } = useSession();
  const mayManage = can(me.permissions, 'organization.manage', 'organization');
  const organization = useOrganization();
  const { notice, area, report } = useNotice(() => undefined);
  const data = organization.data;

  return (
    <Page title={t('organization:title')}>
      <div className="mt-4 flex max-w-xl flex-col gap-4">
        <div ref={area} tabIndex={-1}>
          {/* The one success here is the save. Worded now, as it may have changed the language. */}
          <NoticeRegion
            notice={notice && !notice.failed ? { text: t('organization:saved') } : notice}
          />
        </div>
        {organization.isError && (
          <ErrorState error={organization.error} onRetry={() => void organization.refetch()} />
        )}
        {!data ? (
          !organization.isError && <LoadingState />
        ) : (
          <>
            {mayManage ? <Editor saved={data} report={report} /> : <ReadOnly saved={data} />}
            <dl>
              <dt className="text-sm font-medium">{t('organization:currency')}</dt>
              <dd>{data.currency}</dd>
              <dd className="text-sm text-muted-foreground">{t('organization:currencyFixed')}</dd>
            </dl>
          </>
        )}
      </div>
    </Page>
  );
}

function useLanguageName() {
  const { t } = useT();
  return (locale: string) => {
    const choice = localeChoices(locale).find((other) => other.locale === locale);
    if (!choice?.language) return locale;
    return t(choice.language === 'en' ? 'shell:english' : 'shell:filipino');
  };
}

function ReadOnly({ saved }: { saved: Organization }) {
  const { t } = useT();
  const languageName = useLanguageName();
  return (
    <dl className="flex flex-col gap-3">
      {[
        [t('name'), saved.name],
        [t('organization:timeZone'), saved.timeZone],
        [t('organization:defaultLanguage'), languageName(saved.defaultLocale)],
        ...(saved.webIdleSignOutMinutes === undefined
          ? []
          : [[t('organization:webIdleSignOut'), String(saved.webIdleSignOutMinutes)]]),
      ].map(([term, value]) => (
        <div key={term}>
          <dt className="text-sm font-medium">{term}</dt>
          <dd className="break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

const FIELDS = ['name', 'timeZone', 'defaultLocale', 'webIdleSignOutMinutes'] as const;
type Field = (typeof FIELDS)[number];
type Values = Partial<Record<Field, string>>;

/** Only what the operator touched, so a save never puts back a value someone else has changed. */
interface Draft {
  /** The saved values the editing started from, so another person's change is noticed. */
  base: string;
  values: Values;
}

/** As the form holds it: text. */
const stored = (saved: Organization, field: Field) => String(saved[field] ?? '');

const signature = (saved: Organization) => JSON.stringify(FIELDS.map((field) => saved[field]));

function Editor({ saved, report }: { saved: Organization; report: Report }) {
  const { t } = useT();
  const { auth } = useSession();
  const queryClient = useQueryClient();
  const organization = useOrganization();
  const timeZones = useTimeZones();
  const tracked = useTracked(ORGANIZATION_KEY);
  const problem = useProblemText();
  const fieldMessage = useFieldText();
  const languageName = useLanguageName();
  const { busy, run } = useCommand(auth);
  const [draft, setDraft] = useState<Draft>();
  const [refused, setRefused] = useState(false);
  const [reloaded, setReloaded] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [codes, setCodes] = useState<Values>({});
  const [message, setMessage] = useState<string>();
  const inputs = useRef<Partial<Record<Field, HTMLElement | null>>>({});
  const saveButton = useRef<HTMLButtonElement>(null);
  // Focus moves to a refused field once its error is shown, and to Save after a reload.
  const [focus, setFocus] = useState<{ on: Field | 'save' }>();
  useEffect(() => {
    if (!focus) return;
    (focus.on === 'save' ? saveButton.current : inputs.current[focus.on])?.focus();
  }, [focus]);

  // Only an Owner changes the idle time (ADR 0021). An older server has no such setting.
  const mayChangeIdle = saved.callerAccess?.changeWebIdleSignOut === true;
  const value = (field: Field) => draft?.values[field] ?? stored(saved, field);
  const changed: Values = {};
  for (const field of FIELDS) {
    // Only what was touched: trimming an untouched stored value must not count as a change.
    if (draft?.values[field] === undefined) continue;
    if (field === 'webIdleSignOutMinutes' && !mayChangeIdle) continue;
    const next = field === 'defaultLocale' ? value(field) : value(field).trim();
    if (next !== stored(saved, field)) changed[field] = next;
  }
  const dirty = Object.keys(changed).length > 0;
  const current = signature(saved);
  const stale = refused || (dirty && draft?.base !== current);
  // Edits that change nothing are forgotten, also when it is the server that caught up.
  if (draft && !dirty && draft.base !== current) {
    setDraft(undefined);
    setRefused(false);
    setReloaded(false);
  }
  if (confirming && (stale || !changed.timeZone)) setConfirming(false);
  const cannotSave = busy || stale || !dirty;
  const zones = timeZoneChoices(timeZones.data?.timeZones ?? [], saved.timeZone, value('timeZone'));

  const change = (field: Field, next: string) => {
    if (busy) return;
    report(undefined);
    setMessage(undefined);
    setCodes((old) => ({ ...old, [field]: undefined }));
    setDraft((old) => ({
      base: old && dirty ? old.base : current,
      values: { ...old?.values, [field]: next === stored(saved, field) ? undefined : next },
    }));
  };
  const discard = () => {
    setDraft(undefined);
    setRefused(false);
    setReloaded(false);
    setCodes({});
    setMessage(undefined);
  };
  const refuse = (errors: Values) => {
    setCodes(errors);
    const first = FIELDS.find((field) => errors[field]);
    if (first) setFocus({ on: first });
  };

  function submit(event: FormEvent) {
    event.preventDefault();
    if (cannotSave) return;
    setMessage(undefined);
    const checked = validateForm(organizationSchema, {
      // Stored values are not judged again when they are not being changed.
      name: changed.name ?? 'unchanged',
      timeZone: changed.timeZone ?? 'UTC',
    });
    const idle =
      changed.webIdleSignOutMinutes === undefined
        ? undefined
        : validateForm(webIdleSignOutSchema, {
            webIdleSignOutMinutes: changed.webIdleSignOutMinutes,
          });
    if (!checked.ok || idle?.ok === false) {
      return refuse({
        ...(checked.ok ? {} : checked.errors),
        ...(idle?.ok === false ? idle.errors : {}),
      });
    }
    setCodes({});
    if (changed.timeZone) return setConfirming(true);
    void save();
  }

  async function save() {
    setConfirming(false);
    report(undefined);
    setMessage(undefined);
    const { webIdleSignOutMinutes: minutes, ...texts } = changed;
    const body = {
      version: saved.version,
      ...texts,
      ...(minutes === undefined ? {} : { webIdleSignOutMinutes: Number(minutes) }),
    };
    const outcome = await run(JSON.stringify(body), () =>
      tracked(
        () => auth.client.request('patch', '/organization', { body }),
        async (next) => {
          // An older answer still on its way must not replace this one.
          await queryClient.cancelQueries({ queryKey: ORGANIZATION_KEY });
          queryClient.setQueryData<Organization>(ORGANIZATION_KEY, next);
        },
      ),
    );
    if (!outcome) return;
    if (outcome.ok) {
      discard();
      report({ text: t('organization:saved') });
      return;
    }
    const { error } = outcome;
    if (hasCode(error, 'stale_version')) return setRefused(true);
    // The permission to do this has gone, and with it this form: say so where it stays.
    if (hasCode(error, 'forbidden')) return report({ text: problem(error), failed: true });
    const fields = serverFields(error);
    if (FIELDS.some((field) => fields[field])) refuse(fields);
    // The list may be out of date.
    if (fields.timeZone) void timeZones.refetch();
    setMessage(problem(error));
    if (isForbidden(error)) void organization.refetch();
  }

  async function refresh() {
    const answer = await organization.refetch();
    const latest = answer.data;
    if (answer.isError || !latest) return setMessage(t('errors:network'));
    // Only what still differs is kept.
    setDraft((old) => {
      if (!old) return old;
      const values: Values = {};
      for (const field of FIELDS) {
        if (old.values[field]?.trim() !== stored(latest, field)) values[field] = old.values[field];
      }
      return { base: signature(latest), values };
    });
    setRefused(false);
    setReloaded(true);
    setMessage(undefined);
    setFocus({ on: 'save' });
  }

  const savedNow = (field: Field) =>
    reloaded && changed[field] !== undefined
      ? t('organization:savedNow', {
          value: field === 'defaultLocale' ? languageName(saved[field]) : stored(saved, field),
        })
      : undefined;
  const ref = (field: Field) => (element: HTMLElement | null) => {
    inputs.current[field] = element;
  };
  const timeZoneError =
    codes.timeZone === 'invalid_value'
      ? t('organization:timeZoneRefused')
      : fieldMessage(codes.timeZone);

  // Not before the list of zones has come or failed: a choice of one would look complete.
  if (timeZones.isPending) return <LoadingState />;

  return (
    <>
      {/* Without the list only the current zone can be chosen; the rest of the form works. */}
      {timeZones.isError && (
        <ErrorState error={timeZones.error} onRetry={() => void timeZones.refetch()} />
      )}
      <form method="post" noValidate onSubmit={submit} className="flex flex-col gap-4">
        <TextField
          ref={ref('name')}
          label={t('name')}
          autoComplete="off"
          required
          readOnly={busy}
          value={value('name')}
          onChange={(event) => change('name', event.target.value)}
          hint={savedNow('name')}
          error={fieldMessage(codes.name)}
        />
        <SelectField
          ref={ref('timeZone')}
          label={t('organization:timeZone')}
          aria-disabled={busy}
          value={value('timeZone')}
          onChange={(event) => change('timeZone', event.target.value)}
          hint={savedNow('timeZone')}
          error={timeZoneError}
        >
          {zones.map((zone) => (
            <option key={zone} value={zone}>
              {zone}
            </option>
          ))}
        </SelectField>
        <SelectField
          ref={ref('defaultLocale')}
          label={t('organization:defaultLanguage')}
          aria-disabled={busy}
          value={value('defaultLocale')}
          onChange={(event) => change('defaultLocale', event.target.value)}
          hint={savedNow('defaultLocale') ?? t('organization:languageHint')}
          error={fieldMessage(codes.defaultLocale)}
        >
          {localeChoices(saved.defaultLocale).map(({ locale }) => (
            <option key={locale} value={locale}>
              {languageName(locale)}
            </option>
          ))}
        </SelectField>
        {saved.webIdleSignOutMinutes !== undefined &&
          (mayChangeIdle ? (
            <TextField
              ref={ref('webIdleSignOutMinutes')}
              label={t('organization:webIdleSignOut')}
              inputMode="numeric"
              autoComplete="off"
              required
              readOnly={busy}
              value={value('webIdleSignOutMinutes')}
              onChange={(event) => change('webIdleSignOutMinutes', event.target.value)}
              hint={savedNow('webIdleSignOutMinutes') ?? t('organization:webIdleSignOutHint')}
              error={fieldMessage(codes.webIdleSignOutMinutes)}
            />
          ) : (
            <dl>
              <dt className="text-sm font-medium">{t('organization:webIdleSignOut')}</dt>
              <dd>{saved.webIdleSignOutMinutes}</dd>
              <dd className="text-sm text-muted-foreground">
                {t('organization:webIdleSignOutOwnerOnly')}
              </dd>
            </dl>
          ))}
        {stale && <StaleNotice onReload={() => void refresh()} />}
        <FormError>{message}</FormError>
        <div className="flex flex-wrap gap-2">
          <Button ref={saveButton} type="submit" aria-disabled={cannotSave}>
            {t(busy ? 'saving' : 'organization:saveChanges')}
          </Button>
          {dirty && (
            <Button
              variant="outline"
              aria-disabled={busy}
              onClick={() => {
                if (busy) return;
                // After a refusal the values on the screen are old.
                if (refused) void organization.refetch();
                discard();
              }}
            >
              {t('operators:discard')}
            </Button>
          )}
        </div>
      </form>
      {confirming && !stale && changed.timeZone && (
        <Modal
          title={t('organization:timeZone')}
          description={
            <>
              <p>
                {t('organization:timeZoneConfirm', {
                  from: saved.timeZone,
                  to: changed.timeZone,
                })}
              </p>
              <p>{t('organization:timeZoneEffect')}</p>
            </>
          }
          onClose={() => setConfirming(false)}
        >
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirming(false)}>
              {t('cancel')}
            </Button>
            <Button onClick={() => void save()}>{t('confirm')}</Button>
          </div>
        </Modal>
      )}
    </>
  );
}
