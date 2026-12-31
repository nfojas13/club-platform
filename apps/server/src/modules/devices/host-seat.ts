import type { HostConfigData, HostSeatStateData } from '@club/contracts';
import type { HostSeat } from '../../db/host-repository.js';

/**
 * `host.config` and `host.seat_state` of a seat, for a socket with this boot id. A session that
 * another boot id started is left out (P2-38): that PC sees nobody signed in. `stateKey` is the
 * state without the server's time, which alone is no change.
 */
export function seatMessages(
  seat: HostSeat,
  bootId: string,
): { config: HostConfigData; state: HostSeatStateData; stateKey: string } {
  const { serverTime, staffLocked, maintenance, session, trialReleaseMinutes } = seat;
  // Field by field: nothing else a row may carry is ever sent.
  const config: HostConfigData = {
    stationId: seat.stationId,
    stationNumber: seat.stationNumber,
    stationName: seat.stationName,
    lockMode: seat.lockMode,
    ...(trialReleaseMinutes === undefined ? {} : { trialReleaseMinutes }),
    guestSignInEnabled: seat.guestSignInEnabled,
    offlineTimeoutSeconds: seat.offlineTimeoutSeconds,
  };
  let shown: HostSeatStateData['session'];
  if (session?.bootId === bootId) {
    const { sessionId, customerKind, displayName, startedAt } = session;
    shown = { sessionId, customerKind, displayName, startedAt };
  }
  const state = { ...(shown === undefined ? {} : { session: shown }), staffLocked, maintenance };
  return { config, state: { serverTime, ...state }, stateKey: JSON.stringify(state) };
}
