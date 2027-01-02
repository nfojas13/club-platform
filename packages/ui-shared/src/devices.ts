// What staff can do with an added PC, and the order the PCs are listed in, shared by web and
// mobile. It decides only what to offer: the server decides whether it happens.
import type { Device } from '@club/contracts';

export type DeviceAction = 'replace' | 'block' | 'allow' | 'remove';

/** All of them are confirmed and need `devices.manage` in the PC's branch. */
export function deviceActions({
  status,
  stationId,
}: Pick<Device, 'status' | 'stationId'>): DeviceAction[] {
  if (status === 'removed') return ['allow'];
  if (status === 'blocked') return ['allow', 'remove'];
  // A PC without a seat has none to move from.
  return stationId === undefined ? ['block', 'remove'] : ['replace', 'block', 'remove'];
}

/** By seat number; PCs without a seat come last, the newest of them first. */
export function compareDevices(
  a: Pick<Device, 'stationNumber' | 'addedAt'>,
  b: Pick<Device, 'stationNumber' | 'addedAt'>,
): number {
  const number = (a.stationNumber ?? Infinity) - (b.stationNumber ?? Infinity);
  // Infinity - Infinity is NaN: both are without a seat.
  return number || b.addedAt.localeCompare(a.addedAt);
}
