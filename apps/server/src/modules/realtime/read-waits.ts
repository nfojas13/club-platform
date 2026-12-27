import { GATEWAY_TIMINGS, REASON_TIMEOUT_MS } from './gateway.js';

/**
 * How long a read of the gateway waits for a connection of its share: never longer than the gateway
 * waits for the read, so that a read it has given up on does not stay queued.
 */
export const gatewayReadWaits = (connectionTimeoutMs: number) => ({
  access: Math.min(connectionTimeoutMs, GATEWAY_TIMINGS.loadMs),
  reason: Math.min(connectionTimeoutMs, REASON_TIMEOUT_MS),
});
