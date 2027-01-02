// The PCs the server knows, by MAC address (P2-36). Renaming, renumbering and the group belong to
// the seat, so they are done on the seat's own page.
import { compareDevices, deviceActions, type DeviceAction } from '@club/ui-shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { EmptyState, ErrorState, LoadingState } from '../components/states';
import { Button } from '../components/ui/button';
import { SelectField } from '../components/ui/select-field';
import { useT } from '../i18n';
import { hasCode, outcomeUnknown, useSession } from '../shared/data';
import { ActionDialog, NoticeRegion, useTime, type Notice, type Report } from '../shared/parts';
import {
  devicesKey,
  stationsKey,
  useAccept,
  useBranchMay,
  useDevices,
  useStations,
  type Device,
} from './data';
import { HostsPage } from './HostsPage';
import { SetupCodes } from './SetupCodes';

export function Devices() {
  return <HostsPage>{(branchId) => <Pcs branchId={branchId} />}</HostsPage>;
}

interface Ask {
  readonly action: DeviceAction;
  readonly id: string;
}

/** The seat of a PC, or what stands for a PC without one. */
function useDeviceName() {
  const { t } = useT();
  return (device: Device) =>
    device.stationName === undefined
      ? `${t('hosts:devices.unseated')}: ${device.computerName ?? device.macAddress}`
      : `${t('hosts:seat', { number: device.stationNumber! })}: ${device.stationName}`;
}

function Pcs({ branchId }: { branchId: string }) {
  const { t } = useT();
  const { manageDevices, manageHosts } = useBranchMay(branchId);
  const devices = useDevices(branchId);
  const time = useTime();
  const nameOf = useDeviceName();
  const [notice, setNotice] = useState<Notice>();
  const [ask, setAsk] = useState<Ask>();
  const asked = devices.data?.find((device) => device.id === ask?.id);
  const items = [...(devices.data ?? [])].sort(compareDevices);

  return (
    <>
      <NoticeRegion notice={notice} />
      {manageDevices && <SetupCodes branchId={branchId} report={setNotice} />}
      {devices.error && <ErrorState error={devices.error} onRetry={() => void devices.refetch()} />}
      {!devices.data ? (
        !devices.error && <LoadingState />
      ) : items.length === 0 ? (
        <EmptyState>{t('hosts:devices.none')}</EmptyState>
      ) : (
        <ul aria-label={t('hosts:pcs')} className="flex flex-col gap-2">
          {items.map((device) => {
            const name = nameOf(device);
            const facts = [
              [t('hosts:devices.mac'), device.macAddress],
              [t('hosts:devices.ip'), device.ipAddress],
              [t('hosts:devices.version'), device.clientVersion],
              [t('hosts:devices.computer'), device.computerName],
              [t('hosts:devices.added'), time(device.addedAt)],
            ];
            return (
              <li
                key={device.id}
                className="flex flex-col gap-2 rounded-md border border-border p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="min-w-0 font-semibold break-words">{name}</h2>
                  <span className="text-sm font-medium">{t(`hosts:devices.${device.status}`)}</span>
                </div>
                {device.duplicate && (
                  <p className="rounded-md bg-warning px-3 py-2 text-sm font-medium text-warning-foreground">
                    {t('hosts:devices.duplicate')}
                  </p>
                )}
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                  {facts.map(([label, value]) => (
                    <div key={label} className="contents">
                      <dt className="text-muted-foreground">{label}</dt>
                      <dd className="min-w-0 break-all">{value ?? t('hosts:devices.unknown')}</dd>
                    </div>
                  ))}
                </dl>
                <div className="flex flex-wrap items-center gap-2">
                  {manageHosts && device.stationId !== undefined && (
                    <Link
                      to={`/pcs/seats/${device.stationId}`}
                      aria-label={t('hosts:devices.editSeatNamed', {
                        number: device.stationNumber!,
                      })}
                      className="inline-flex min-h-11 items-center rounded-md border border-input px-3 text-sm font-medium hover:bg-muted"
                    >
                      {t('hosts:devices.editSeat')}
                    </Link>
                  )}
                  {manageDevices &&
                    deviceActions(device).map((action) => (
                      <Button
                        key={action}
                        variant="outline"
                        aria-label={t('hosts:devices.actionNamed', {
                          action: t(`hosts:devices.${action}`),
                          name,
                        })}
                        onClick={() => {
                          setNotice(undefined);
                          setAsk({ action, id: device.id });
                        }}
                      >
                        {t(`hosts:devices.${action}`)}
                      </Button>
                    ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {ask && asked && (
        <DeviceDialog
          key={`${ask.action}:${ask.id}`}
          action={ask.action}
          device={asked}
          devices={items}
          reload={async () => {
            const answer = await devices.refetch();
            return answer.isError ? undefined : answer.data?.find((other) => other.id === ask.id);
          }}
          onClose={() => setAsk(undefined)}
          report={setNotice}
        />
      )}
    </>
  );
}

const DONE = {
  replace: 'hosts:devices.replaced',
  block: 'hosts:devices.blockedNow',
  allow: 'hosts:devices.allowedNow',
  remove: 'hosts:devices.removedNow',
} as const;

/** The status an action leaves the PC in. Replace leaves it one it can be replaced in again. */
const LEADS_TO: Partial<Record<DeviceAction, Device['status']>> = {
  block: 'blocked',
  allow: 'active',
  remove: 'removed',
};

function DeviceDialog({
  action,
  device,
  devices,
  reload,
  onClose,
  report,
}: {
  action: DeviceAction;
  /** As the list has it now. */
  device: Device;
  devices: Device[];
  reload: () => Promise<Device | undefined>;
  onClose: () => void;
  report: Report;
}) {
  const { t } = useT();
  const { auth } = useSession();
  const { manageDevices } = useBranchMay(device.branchId);
  const accept = useAccept();
  const nameOf = useDeviceName();
  const stations = useStations(device.branchId);
  const [seatId, setSeatId] = useState('');
  const [missing, setMissing] = useState(false);
  // A request is on its way, or no answer came: the list may already show what it did.
  const [unanswered, setUnanswered] = useState(false);
  const replacing = action === 'replace';
  const seats = [...(stations.data ?? [])]
    // The chosen seat stays, even once this PC is shown on it: a lost answer is sent again.
    .filter(
      (station) => (station.id !== device.stationId || station.id === seatId) && !station.retired,
    )
    .sort((a, b) => a.number - b.number);
  const chosen = seats.some((station) => station.id === seatId);
  const replaced = chosen
    ? devices.find((other) => other.stationId === seatId && other.id !== device.id)
    : undefined;
  const done = unanswered && device.status === LEADS_TO[action];
  const body =
    action === 'allow' && device.status === 'removed'
      ? 'hosts:devices.allowRemovedBody'
      : (`hosts:devices.${action}Body` as const);

  return (
    <ActionDialog<Device>
      title={replacing ? t('hosts:devices.replaceTitle') : t(`hosts:devices.${action}`)}
      identity={`${nameOf(device)} (${device.macAddress})`}
      body={t(body)}
      confirm={t(`hosts:devices.${action}`)}
      version={device.version}
      reload={async () => {
        if (replacing) void stations.refetch();
        return (await reload())?.version;
      }}
      current={t('hosts:devices.statusNow', { status: t(`hosts:devices.${device.status}`) })}
      blocked={
        !manageDevices
          ? t('errors:problem.forbidden')
          : done || deviceActions(device).includes(action)
            ? undefined
            : t('hosts:devices.noLonger')
      }
      selection={seatId}
      check={() => {
        setMissing(replacing && !chosen);
        return !replacing || chosen;
      }}
      send={async (_value, version, idempotencyKey) => {
        const path = { branchId: device.branchId, deviceId: device.id };
        setUnanswered(true);
        try {
          return await (action === 'replace'
            ? auth.client.request('post', '/branches/{branchId}/devices/{deviceId}/replace', {
                path,
                body: { version, stationId: seatId },
                idempotencyKey,
              })
            : auth.client.request('post', `/branches/{branchId}/devices/{deviceId}/${action}`, {
                path,
                body: { version },
                idempotencyKey,
              }));
        } catch (error) {
          setUnanswered(outcomeUnknown(error) || hasCode(error, 'idempotency_request_in_progress'));
          throw error;
        }
      }}
      onDone={(changed) => {
        onClose();
        report({ text: t(DONE[action]) });
        if (changed) {
          void accept<Device[]>(devicesKey(device.branchId), (old) =>
            old.map((other) => (other.id === changed.id ? changed : other)),
          );
        }
        // Seats are retired and moved by these.
        void accept<unknown>(stationsKey(device.branchId), (old) => old);
      }}
      onClose={onClose}
      report={report}
    >
      {replacing &&
        (stations.error ? (
          <ErrorState error={stations.error} onRetry={() => void stations.refetch()} />
        ) : !stations.data ? (
          <LoadingState />
        ) : seats.length === 0 ? (
          <p role="status">{t('hosts:devices.noOtherSeat')}</p>
        ) : (
          <SelectField
            label={t('hosts:devices.replaceSeat')}
            name="stationId"
            value={seatId}
            onChange={(event) => {
              setSeatId(event.target.value);
              setMissing(false);
            }}
            error={missing ? t('errors:field.required') : undefined}
          >
            <option value="">{t('hosts:devices.chooseSeat')}</option>
            {seats.map((station) => {
              const seat = `${t('hosts:seat', { number: station.number })}: ${station.name}`;
              return (
                <option key={station.id} value={station.id}>
                  {station.deviceId ? seat : t('hosts:devices.seatWithoutPc', { seat })}
                </option>
              );
            })}
          </SelectField>
        ))}
      {replacing && (
        <p role="status" className="text-sm font-medium break-words">
          {replaced && t('hosts:devices.replacedPc', { mac: replaced.macAddress })}
        </p>
      )}
    </ActionDialog>
  );
}
