/** The status of a seat on the live map (P2-14). Calculated from what is true now, never stored. */

export type MapStatus =
  'offline' | 'idle' | 'in_use' | 'locked' | 'connection_lost' | 'maintenance' | 'out_of_order';

export interface SeatFacts {
  readonly serviceState: 'in_service' | 'maintenance' | 'out_of_order';
  /** The seat has a PC whose connection answers. */
  readonly connected: boolean;
  /** The status of the open session; left out when the seat has none. */
  readonly session?: 'suspended' | 'active' | 'pending' | undefined;
  readonly staffLocked: boolean;
}

/** In the order of precedence of the contract (`MapStatus`). */
export function mapStatus(seat: SeatFacts): MapStatus {
  if (seat.serviceState !== 'in_service') return seat.serviceState;
  if (seat.session === undefined && !seat.connected) return 'offline';
  if (seat.session === 'pending') return 'connection_lost';
  if (seat.session !== undefined) return 'in_use';
  return seat.staffLocked ? 'locked' : 'idle';
}
