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

/** The manager socket (README, "WebSocket protocol"). Server and clients import these. */
export const MANAGER_SOCKET_PATH = '/ws/v1/manager';

export const SOCKET_LIMITS = {
  /** From the upgrade to the first accepted authenticate. */
  authTimeoutMs: 5_000,
  /** Largest message a client may send, in bytes. */
  maxMessageBytes: 8_192,
  /** Per socket: a token bucket of this size, refilled at messagesPerSecond. */
  messageBurst: 20,
  messagesPerSecond: 2,
  maxTopics: 50,
  heartbeatIntervalSeconds: 25,
  /** The server closes a socket that sent nothing for this long. */
  idleTimeoutMs: 90_000,
  maxSocketsPerSession: 10,
  maxSockets: 500,
  /** Sockets of one operator over all sessions. */
  maxSocketsPerOperator: 20,
  maxUnauthenticatedSockets: 200,
  /*
   * Per client address: the address HTTP uses (TRUST_PROXY), IPv6 by its /64. Several operators
   * may share one address, so these are not per-person limits.
   */
  maxUnauthenticatedSocketsPerAddress: 20,
  /** Upgrade requests: a token bucket of this size, refilled at upgradesPerSecondPerAddress. */
  upgradeBurstPerAddress: 60,
  upgradesPerSecondPerAddress: 2,
  /** Unsent data above this closes a slow reader. */
  maxBufferedBytes: 1_048_576,
} as const;

export const SOCKET_CLOSE = {
  /** The server is stopping. */
  goingAway: 1001,
  messageTooBig: 1009,
  /** Unavailable, at capacity or too slow: reconnect with backoff. */
  tryAgainLater: 1013,
  badMessage: 4400,
  /** No valid token or the session ended: refresh, then reconnect. */
  unauthenticated: 4401,
  passwordChangeRequired: 4403,
  timeout: 4408,
  rateLimited: 4429,
} as const;
