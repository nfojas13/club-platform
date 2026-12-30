import { stationSchema, validateForm } from '@club/ui-shared';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { Checkbox, FormError, TextField } from '../components/ui/form';
import { SelectField } from '../components/ui/select-field';
import { useT } from '../i18n';
import { useSession } from '../shared/data';
import {
  ActionDialog,
  NoticeRegion,
  StaleNotice,
  useFieldText,
  type Notice,
  type Report,
} from '../shared/parts';
import {
  stationsKey,
  useAccept,
  useBranchMay,
  useHostGroups,
  useStations,
  type HostGroup,
  type Station,
} from './data';
import { HostsPage } from './HostsPage';
import { useRecordForm } from './useRecordForm';

export function StationDetail() {
  const { stationId = '' } = useParams();
  return (
    <HostsPage>
      {(branchId) => <Seat key={stationId} branchId={branchId} id={stationId} />}
    </HostsPage>
  );
}

const formValues = (station: Station) => ({
  number: String(station.number),
  name: station.name,
  hostGroupId: station.hostGroupId ?? '',
  lockMode: station.lockMode as string,
  trialReleaseMinutes: String(station.trialReleaseMinutes ?? ''),
});

function Seat({ branchId, id }: { branchId: string; id: string }) {
  const { t } = useT();
  const stations = useStations(branchId);
  const groups = useHostGroups(branchId);
  const may = useBranchMay(branchId);
  const [notice, setNotice] = useState<Notice>();
  const station = stations.data?.find((other) => other.id === id);
  const failed = stations.error ?? groups.error;

  /** The latest record, or undefined if it could not be had. */
  const reload = async () => {
    const answer = await stations.refetch();
    return answer.isError ? undefined : answer.data?.find((other) => other.id === id);
  };

  return (
    <>
      <Link to="/pcs" className="inline-flex min-h-11 items-center self-start underline">
        {t('back')}
      </Link>
      <NoticeRegion notice={notice} />
      {failed && (
        <ErrorState
          error={failed}
          onRetry={() => void Promise.all([stations.refetch(), groups.refetch()])}
        />
      )}
      {!stations.data || !groups.data ? (
        !failed && <LoadingState />
      ) : !station ? (
        <p role="status">{t('hosts:seatGone')}</p>
      ) : (
        <>
          <h2 className="text-lg font-semibold break-words">
            {`${t('hosts:seat', { number: station.number })}: ${station.name}`}
          </h2>
          <p className="text-sm">
            {t(`hosts:${station.serviceState}`)}
            {' · '}
            {t(station.deviceId ? 'hosts:hasPc' : 'hosts:noPc')}
          </p>
          {may.manageHosts ? (
            <SeatForm station={station} groups={groups.data} reload={reload} report={setNotice} />
          ) : (
            <Facts station={station} groups={groups.data} />
          )}
          {may.manageHosts && <Remove station={station} reload={reload} report={setNotice} />}
        </>
      )}
    </>
  );
}

function Facts({ station, groups }: { station: Station; groups: HostGroup[] }) {
  const { t } = useT();
  const facts = [
    [
      t('hosts:group'),
      groups.find((group) => group.id === station.hostGroupId)?.name ?? t('hosts:noGroup'),
    ],
    [t('hosts:lockMode'), t(`hosts:${station.lockMode}`)],
    ...(station.trialReleaseMinutes === undefined
      ? []
      : [[t('hosts:trialMinutes'), String(station.trialReleaseMinutes)]]),
  ];
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
      {facts.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0 break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function SeatForm({
  station,
  groups,
  reload,
  report,
}: {
  station: Station;
  groups: HostGroup[];
  reload: () => Promise<Station | undefined>;
  report: Report;
}) {
  const { t } = useT();
  const { auth } = useSession();
  const { manageDevices } = useBranchMay(station.branchId);
  const accept = useAccept();
  const fieldMessage = useFieldText();
  const form = useRecordForm({
    saved: formValues(station),
    reload: async () => {
      const latest = await reload();
      return latest && formValues(latest);
    },
    report,
  });
  const { values } = form;
  const saved = formValues(station);
  const cannotSave = form.busy || form.stale || !form.dirty;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (cannotSave) return;
    const checked = validateForm(stationSchema, values);
    form.setErrors(checked.ok ? {} : checked.errors);
    if (!checked.ok) return form.setMessage(t('errors:problem.validation_failed'));
    const has = (key: keyof typeof values) => form.changed.includes(key);
    const { number, name, trialReleaseMinutes } = checked.data;
    void form.save(
      () =>
        auth.client.request('patch', '/branches/{branchId}/stations/{stationId}', {
          path: { branchId: station.branchId, stationId: station.id },
          body: {
            version: station.version,
            ...(has('number') ? { number: number! } : {}),
            ...(has('name') ? { name } : {}),
            ...(has('hostGroupId') ? { hostGroupId: values.hostGroupId || null } : {}),
            ...(has('lockMode') ? { lockMode: values.lockMode as Station['lockMode'] } : {}),
            ...(has('trialReleaseMinutes') ? { trialReleaseMinutes } : {}),
          },
        }),
      (answer) => {
        report({ text: t('hosts:seatSaved') });
        void accept<Station[]>(stationsKey(station.branchId), (old) =>
          old.map((other) => (other.id === answer.id ? answer : other)),
        );
      },
    );
  }

  const text = (key: 'number' | 'name' | 'trialReleaseMinutes') => ({
    name: key,
    autoComplete: 'off',
    readOnly: form.busy,
    value: values[key],
    onChange: (event: { target: { value: string } }) => form.set(key, event.target.value),
    error: fieldMessage(form.errors[key]),
  });
  const now = (value: string) => (form.reloaded ? t('hosts:savedNow', { value }) : undefined);
  const groupName = groups.find((group) => group.id === saved.hostGroupId)?.name;
  // Turning the lock off, or starting a trial release, opens a PC: that needs devices.manage.
  const lockModes = (['follow_image', 'lock_on', 'lock_off'] as const).filter(
    (mode) => mode !== 'lock_off' || manageDevices || station.lockMode === 'lock_off',
  );

  return (
    <form method="post" noValidate onSubmit={submit} className="flex max-w-sm flex-col gap-3">
      {form.stale && <StaleNotice onReload={() => void form.refresh(t('errors:network'))} />}
      <FormError>{form.message}</FormError>
      <TextField
        label={t('hosts:number')}
        inputMode="numeric"
        required
        hint={now(saved.number)}
        {...text('number')}
      />
      <TextField label={t('name')} required hint={now(saved.name)} {...text('name')} />
      <SelectField
        label={t('hosts:group')}
        name="hostGroupId"
        value={values.hostGroupId}
        hint={now(groupName ?? t('hosts:noGroup'))}
        onChange={(event) => form.set('hostGroupId', event.target.value)}
        error={fieldMessage(form.errors.hostGroupId)}
      >
        <option value="">{t('hosts:noGroup')}</option>
        {groups.map((group) => (
          <option key={group.id} value={group.id}>
            {group.name}
          </option>
        ))}
      </SelectField>
      <SelectField
        label={t('hosts:lockMode')}
        name="lockMode"
        value={values.lockMode}
        hint={now(t(`hosts:${station.lockMode}`)) ?? t('hosts:lockHint')}
        onChange={(event) => form.set('lockMode', event.target.value)}
        error={fieldMessage(form.errors.lockMode)}
      >
        {lockModes.map((mode) => (
          <option key={mode} value={mode}>
            {t(`hosts:${mode}`)}
          </option>
        ))}
      </SelectField>
      {manageDevices ? (
        <TextField
          label={t('hosts:trialMinutes')}
          inputMode="numeric"
          {...text('trialReleaseMinutes')}
          hint={now(saved.trialReleaseMinutes) ?? t('hosts:trialHint')}
        />
      ) : (
        station.trialReleaseMinutes !== undefined && (
          <Checkbox
            label={t('hosts:endTrial')}
            hint={t('hosts:trialOn', { minutes: station.trialReleaseMinutes })}
            checked={values.trialReleaseMinutes === ''}
            onChange={(end) =>
              form.set('trialReleaseMinutes', end ? '' : saved.trialReleaseMinutes)
            }
          />
        )
      )}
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

function Remove({
  station,
  reload,
  report,
}: {
  station: Station;
  reload: () => Promise<Station | undefined>;
  report: Report;
}) {
  const { t } = useT();
  const { auth } = useSession();
  const accept = useAccept();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);

  if (station.deviceId) {
    return <p className="text-sm text-muted-foreground">{t('hosts:seatHasPc')}</p>;
  }
  return (
    <>
      <Button
        variant="outline"
        className="self-start"
        onClick={() => {
          report(undefined);
          setOpen(true);
        }}
      >
        {t('hosts:removeSeat')}
      </Button>
      {open && (
        <ActionDialog<never>
          title={t('hosts:removeSeat')}
          identity={`${t('hosts:seat', { number: station.number })}: ${station.name}`}
          body={t('hosts:removeSeatConfirm')}
          confirm={t('hosts:removeSeat')}
          repeatable={false}
          version={station.version}
          reload={async () => (await reload())?.version}
          send={async (_value, version) => {
            await auth.client.request('delete', '/branches/{branchId}/stations/{stationId}', {
              path: { branchId: station.branchId, stationId: station.id },
              query: { version },
            });
            return undefined;
          }}
          onDone={() => {
            void accept<Station[]>(stationsKey(station.branchId), (old) =>
              old.filter((other) => other.id !== station.id),
            );
            void navigate('/pcs', { state: { removed: true } });
          }}
          onClose={() => setOpen(false)}
          report={report}
        />
      )}
    </>
  );
}
