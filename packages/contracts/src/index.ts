import type { EventEnvelope, KnownEvent } from './generated/api.js';
import { EVENT_TYPES } from './generated/event-types.js';
import { PERMISSION_KEYS } from './generated/permission-keys.js';

export type * from './generated/api.js';
export { EVENT_TYPES, PERMISSION_KEYS };

// Placeholder that apps/server still imports. Remove it when P1-10 replaces that import.
export const PACKAGE_NAME = '@club/contracts';

/**
 * A newer server may send types this build does not know. Ignore those; for the rest,
 * `event.type` narrows `event.data`. This does not validate the data.
 */
export function isKnownEvent(event: EventEnvelope): event is KnownEvent {
  return event.v === 1 && (EVENT_TYPES as readonly string[]).includes(event.type);
}
