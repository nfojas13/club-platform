// What staff can do from a seat of the live map, shared by web and mobile. It decides only what to
// offer and how to word the answer: the server decides whether an action happens.
import type { LiveStation, StationCommandResult } from '@club/contracts';
import { z } from 'zod';

export type SeatAction =
  | 'signIn'
  | 'signOut'
  | 'lock'
  | 'unlock'
  | 'message'
  | 'restart'
  | 'shutdown'
  | 'wake'
  | 'maintenanceOn'
  | 'maintenanceOff';

/** These are confirmed before they are sent. */
const CONFIRMED = ['signOut', 'restart', 'shutdown', 'maintenanceOn', 'maintenanceOff'] as const;
export type ConfirmedSeatAction = (typeof CONFIRMED)[number];
export const needsConfirmation = (action: SeatAction): action is ConfirmedSeatAction =>
  (CONFIRMED as readonly SeatAction[]).includes(action);

export function seatActions(
  station: Pick<LiveStation, 'session' | 'staffLocked' | 'status' | 'clientVersion'>,
  may: {
    /** `sessions.manage` in the branch. */
    sessions: boolean;
    /** `hosts.control` in the branch. */
    control: boolean;
    /** There is someone to sign in: members can be searched, or guests are allowed. */
    signIn: boolean;
  },
): SeatAction[] {
  const actions: SeatAction[] = [];
  if (may.sessions) {
    if (station.session) actions.push('signOut');
    else if (may.signIn) actions.push('signIn');
  }
  if (may.control) {
    actions.push(station.staffLocked ? 'unlock' : 'lock', 'message', 'restart', 'shutdown');
    // No client version: the seat has no PC to wake.
    if (station.clientVersion !== undefined) actions.push('wake');
    actions.push(station.status === 'maintenance' ? 'maintenanceOff' : 'maintenanceOn');
  }
  return actions;
}

/**
 * How to word the server's answer to a command. `sent` is never worded as done, and `expired` is a
 * failure although the answer is a 200.
 */
export function commandOutcome({ type, status }: Pick<StationCommandResult, 'type' | 'status'>): {
  key:
    | `hosts:action.${'expired' | 'sent'}.${'message' | 'restart' | 'shutdown' | 'wake'}`
    | `hosts:action.applied.${'lock' | 'unlock'}`;
  failed: boolean;
} {
  if (type === 'lock' || type === 'unlock') {
    return { key: `hosts:action.applied.${type}`, failed: false };
  }
  const failed = status === 'expired';
  return { key: `hosts:action.${failed ? 'expired' : 'sent'}.${type}`, failed };
}

/** Control characters other than a line break, and bidirectional overrides (`MessageText`). */
// eslint-disable-next-line no-control-regex -- control characters are what it refuses
const MESSAGE_TEXT = /^[^\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+$/;

export const commandMessageSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, { error: 'required', abort: true })
    // Counted in characters, as the contract does.
    .refine((value) => [...value].length <= 300, { error: 'too_big', abort: true })
    .regex(MESSAGE_TEXT, { error: 'invalid_format' }),
});
