import type { Transaction } from '../../db/index.js';
import { sessionStartRepository as repo, type OpenSession } from '../../db/play-session-start.js';

/**
 * Why the member cannot sit at this seat (someone else has it, or the member is active elsewhere),
 * or the pending sessions of the member that the new one replaces, also one at this seat. The
 * sessions are locked and nothing is written. Null `customerId`: a new guest.
 */
export async function findRoom(
  tx: Transaction,
  stationId: string,
  customerId: string | null,
): Promise<'station_in_use' | 'member_in_use' | OpenSession[]> {
  const open = await repo.lockOpenSessions(tx, stationId, customerId);
  if (open.some((s) => s.stationId === stationId && s.customerId !== customerId)) {
    return 'station_in_use';
  }
  const own = open.filter((s) => s.customerId === customerId);
  const busy = own.find((s) => s.status !== 'pending');
  if (busy !== undefined) return busy.stationId === stationId ? 'station_in_use' : 'member_in_use';
  return own;
}
