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

/**
 * Permission keys that the Owner set does not include, that only an Owner may give or take away, and
 * whose holders only an Owner may manage (ADR 0021).
 */
export const OWNER_ONLY_PERMISSION_KEYS = [
  'operators.idle_signout_exempt',
] as const satisfies readonly (typeof PERMISSION_KEYS)[number][];

/** Web idle sign-out (ADR 0021). The server and the web app import these. */
export const WEB_IDLE_SIGN_OUT = {
  /** Bounds and default of the organization's webIdleSignOutMinutes. */
  minMinutes: 5,
  maxMinutes: 1440,
  defaultMinutes: 30,
  /** The web app sends the activity signal at most this often. */
  signalIntervalSeconds: 60,
  /** Added by the server to the limit, so that input the signal has not reported is not lost. */
  allowanceSeconds: 60,
  /** The web app warns when this much time is left. */
  warningSeconds: 60,
} as const;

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

/**
 * The characters no name may hold (schema DisplayName, ADR 0020), as the inside of a character
 * class. The server and the forms use this, so the rule is written once; a test keeps it equal to
 * the schema's pattern.
 */
export const NAME_FORBIDDEN_CLASS = String.raw`\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}`;
/** Matches a name that holds a forbidden character. */
// The class lists combining marks and joiners on purpose: they are what it refuses.
// eslint-disable-next-line no-misleading-character-class
export const NAME_FORBIDDEN_CHARACTERS = new RegExp(`[${NAME_FORBIDDEN_CLASS}]`, 'u');

/** The host socket, for PCs (README, "Host socket"). */
export const HOST_SOCKET_PATH = '/ws/v1/host';

export const HOST_SOCKET_LIMITS = {
  /** From the upgrade to the first accepted authenticate. */
  authTimeoutMs: 5_000,
  maxMessageBytes: 32_768,
  /** Per socket: a token bucket of this size, refilled at messagesPerSecond. */
  messageBurst: 20,
  messagesPerSecond: 2,
  heartbeatIntervalSeconds: 10,
  /** Silence after which a session is pending and the socket is closed (ADR 0024). */
  idleTimeoutMs: 30_000,
  /** Apart from the manager limits, so PCs can never shut managers out. */
  maxSockets: 1_000,
  maxUnauthenticatedSockets: 500,
  /*
   * Per client address, so that one machine cannot take every place. maxSocketsPerAddress leaves
   * room for a whole club that reaches the server through one address.
   */
  maxSocketsPerAddress: 250,
  maxUnauthenticatedSocketsPerAddress: 20,
} as const;

export const HOST_SOCKET_CLOSE = {
  ...SOCKET_CLOSE,
  /** Another connection with this MAC address still answers. */
  duplicateDevice: 4409,
  /** Blocked or removed: stay locked and ask for a token again later. */
  deviceRefused: 4410,
  clientTooOld: 4426,
} as const;

/** Server discovery and the device protocol (ADR 0023, 0027). C# repeats these in DeviceProtocol. */
export const DEVICE_PROTOCOL = {
  discoveryPort: 47_810,
  maxDiscoveryBytes: 200,
  proofContext: 'club-server-proof-v1',
  deviceTokenMaxSeconds: 600,
  commandTimeoutSeconds: 30,
  /** A PC that lost contact longer ago than this does not resume its session (Q36). */
  resumeLimitSeconds: 900,
} as const;
