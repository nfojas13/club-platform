import { offlineTimeoutSchema, staffCodeSchema, validateForm } from '@club/ui-shared';
import { useRef, useState, type FormEvent } from 'react';
import { ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { Checkbox, FormError, TextField } from '../components/ui/form';
import { SelectField } from '../components/ui/select-field';
import { useT } from '../i18n';
import {
  hasCode,
  isForbidden,
  outcomeUnknown,
  serverFields,
  useCommand,
  useSession,
} from '../shared/data';
import {
  NoticeRegion,
  Section,
  StaleNotice,
  useFieldText,
  useProblemText,
  type Notice,
  type Report,
} from '../shared/parts';
import {
  settingsKey,
  useAccept,
  useBranchMay,
  useHostGroups,
  usePcSettings,
  type HostGroup,
  type PcSettings as Settings,
} from './data';
import { HostsPage } from './HostsPage';
import { useRecordForm } from './useRecordForm';

export function PcSettings() {
  return <HostsPage>{(branchId) => <Loaded branchId={branchId} />}</HostsPage>;
}

const formValues = (settings: Settings) => ({
  guestSignInEnabled: settings.guestSignInEnabled,
  offlineTimeoutSeconds: String(settings.offlineTimeoutSeconds),
  defaultHostGroupId: settings.defaultHostGroupId ?? '',
});

function Loaded({ branchId }: { branchId: string }) {
  const { t } = useT();
  const { manageDevices } = useBranchMay(branchId);
  const settings = usePcSettings(branchId);
  const groups = useHostGroups(branchId);
  const [notice, setNotice] = useState<Notice>();
  const failed = settings.error ?? groups.error;

  /** The latest record, or undefined if it could not be had. */
  const reload = async () => {
    const answer = await settings.refetch();
    return answer.isError ? undefined : answer.data;
  };

  return (
    <>
      <NoticeRegion notice={notice} />
      {failed && (
        <ErrorState
          error={failed}
          onRetry={() => void Promise.all([settings.refetch(), groups.refetch()])}
        />
      )}
      {!settings.data || !groups.data ? (
        !failed && <LoadingState />
      ) : (
        <>
          {manageDevices ? (
            <SettingsForm
              settings={settings.data}
              groups={groups.data}
              reload={reload}
              report={setNotice}
            />
          ) : (
            <Facts settings={settings.data} groups={groups.data} />
          )}
          <Section title={t('hosts:staffCode')}>
            <p className="text-sm">
              {t(settings.data.staffCodeSet ? 'hosts:staffCodeSet' : 'hosts:staffCodeNotSet')}
            </p>
            {manageDevices && (
              <StaffCodeForm settings={settings.data} reload={reload} report={setNotice} />
            )}
          </Section>
        </>
      )}
    </>
  );
}

function Facts({ settings, groups }: { settings: Settings; groups: HostGroup[] }) {
  const { t } = useT();
  const facts = [
    [t('hosts:guestSignIn'), t(settings.guestSignInEnabled ? 'hosts:yes' : 'hosts:no')],
    [t('hosts:offlineTimeout'), String(settings.offlineTimeoutSeconds)],
    [
      t('hosts:defaultGroup'),
      groups.find((group) => group.id === settings.defaultHostGroupId)?.name ?? t('hosts:noGroup'),
    ],
  ];
  return (
    <dl className="flex flex-col gap-2 text-sm">
      {facts.map(([label, value]) => (
        <div key={label}>
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function SettingsForm({
  settings,
  groups,
  reload,
  report,
}: {
  settings: Settings;
  groups: HostGroup[];
  reload: () => Promise<Settings | undefined>;
  report: Report;
}) {
  const { t } = useT();
  const { auth } = useSession();
  const accept = useAccept();
  const fieldMessage = useFieldText();
  const saved = formValues(settings);
  const form = useRecordForm({
    saved,
    reload: async () => {
      const latest = await reload();
      return latest && formValues(latest);
    },
    report,
  });
  const { values } = form;
  const cannotSave = form.busy || form.stale || !form.dirty;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (cannotSave) return;
    const checked = validateForm(offlineTimeoutSchema, values);
    form.setErrors(checked.ok ? {} : checked.errors);
    if (!checked.ok) return form.setMessage(t('errors:problem.validation_failed'));
    const has = (key: keyof typeof values) => form.changed.includes(key);
    void form.save(
      () =>
        auth.client.request('patch', '/branches/{branchId}/pc-settings', {
          path: { branchId: settings.branchId },
          body: {
            version: settings.version,
            ...(has('guestSignInEnabled') ? { guestSignInEnabled: values.guestSignInEnabled } : {}),
            ...(has('offlineTimeoutSeconds')
              ? { offlineTimeoutSeconds: checked.data.offlineTimeoutSeconds! }
              : {}),
            ...(has('defaultHostGroupId')
              ? { defaultHostGroupId: values.defaultHostGroupId || null }
              : {}),
          },
        }),
      (answer) => {
        report({ text: t('hosts:settingsSaved') });
        void accept<Settings>(settingsKey(settings.branchId), () => answer);
      },
    );
  }

  const now = (value: string) => (form.reloaded ? t('hosts:savedNow', { value }) : undefined);

  return (
    <form method="post" noValidate onSubmit={submit} className="flex max-w-sm flex-col gap-3">
      {form.stale && <StaleNotice onReload={() => void form.refresh(t('errors:network'))} />}
      <FormError>{form.message}</FormError>
      <Checkbox
        label={t('hosts:guestSignIn')}
        hint={now(t(saved.guestSignInEnabled ? 'hosts:yes' : 'hosts:no'))}
        checked={values.guestSignInEnabled}
        onChange={(checked) => form.set('guestSignInEnabled', checked)}
      />
      <TextField
        label={t('hosts:offlineTimeout')}
        name="offlineTimeoutSeconds"
        inputMode="numeric"
        autoComplete="off"
        required
        readOnly={form.busy}
        value={values.offlineTimeoutSeconds}
        onChange={(event) => form.set('offlineTimeoutSeconds', event.target.value)}
        hint={now(saved.offlineTimeoutSeconds) ?? t('hosts:offlineHint')}
        error={fieldMessage(form.errors.offlineTimeoutSeconds)}
      />
      <SelectField
        label={t('hosts:defaultGroup')}
        name="defaultHostGroupId"
        value={values.defaultHostGroupId}
        hint={now(
          groups.find((group) => group.id === saved.defaultHostGroupId)?.name ?? t('hosts:noGroup'),
        )}
        onChange={(event) => form.set('defaultHostGroupId', event.target.value)}
        error={fieldMessage(form.errors.defaultHostGroupId)}
      >
        <option value="">{t('hosts:noGroup')}</option>
        {groups.map((group) => (
          <option key={group.id} value={group.id}>
            {group.name}
          </option>
        ))}
      </SelectField>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" aria-disabled={cannotSave}>
          {t(form.busy ? 'saving' : 'hosts:save')}
        </Button>
        {form.dirty && (
          <Button
            variant="outline"
            aria-disabled={form.busy}
            onClick={() => !form.busy && form.reset()}
          >
            {t('operators:discard')}
          </Button>
        )}
      </div>
    </form>
  );
}

/** A Firefox that cannot mask a text field gets a password field: the code must never be plain. */
const canMask = () =>
  !navigator.userAgent.includes('Firefox') || CSS.supports('-webkit-text-security', 'disc');

/**
 * The code is write-only. It is held in this field until it is sent, then dropped whatever the
 * answer: it must not reach a cache, a log, an address or an idempotency signature.
 */
function StaffCodeForm({
  settings,
  reload,
  report,
}: {
  settings: Settings;
  reload: () => Promise<Settings | undefined>;
  report: Report;
}) {
  const { t } = useT();
  const { auth } = useSession();
  const accept = useAccept();
  const problem = useProblemText();
  const fieldMessage = useFieldText();
  const { busy, run } = useCommand(auth);
  const [staffCode, setStaffCode] = useState('');
  const [show, setShow] = useState(false);
  const [code, setCode] = useState<string>();
  const [message, setMessage] = useState<string>();
  const input = useRef<HTMLInputElement>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setMessage(undefined);
    const checked = validateForm(staffCodeSchema, { staffCode });
    setCode(checked.ok ? undefined : checked.errors.staffCode);
    if (!checked.ok) return input.current?.focus();
    report(undefined);
    setStaffCode('');
    setShow(false);
    // The signature is a fixed word: useCommand remembers it, so it must not hold the code.
    const outcome = await run('staff-code', () =>
      auth.client.request('put', '/branches/{branchId}/pc-settings/staff-code', {
        path: { branchId: settings.branchId },
        body: { version: settings.version, staffCode: checked.data.staffCode },
      }),
    );
    if (!outcome) return;
    if (outcome.ok) {
      report({ text: t('hosts:staffCodeSaved') });
      return void accept<Settings>(settingsKey(settings.branchId), () => outcome.value);
    }
    const { error } = outcome;
    const stale = hasCode(error, 'stale_version');
    setCode(serverFields(error).staffCode);
    setMessage(stale ? t('hosts:staffCodeStale') : problem(error));
    if (stale || isForbidden(error) || outcomeUnknown(error)) void reload();
  }

  return (
    <form
      method="post"
      noValidate
      onSubmit={(event) => void submit(event)}
      className="flex max-w-sm flex-col gap-3"
    >
      <FormError>{message ?? (code && t('errors:problem.validation_failed'))}</FormError>
      <TextField
        ref={input}
        label={t('hosts:newStaffCode')}
        name="staffCode"
        // Not a password field, so that no browser offers to save the code over the operator's own
        // login. It is masked by the style sheet instead.
        type={show || canMask() ? 'text' : 'password'}
        data-masked={show ? undefined : true}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        required
        value={staffCode}
        onChange={(event) => setStaffCode(event.target.value)}
        hint={t('hosts:staffCodeHint')}
        error={code === 'password_too_weak' ? t('hosts:staffCodeWeak') : fieldMessage(code)}
      />
      <Checkbox label={t('hosts:showCode')} checked={show} onChange={setShow} />
      <Button type="submit" className="self-start" aria-disabled={busy}>
        {t(busy ? 'saving' : 'hosts:setStaffCode')}
      </Button>
    </form>
  );
}
