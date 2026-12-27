import { describe, expect, it } from 'vitest';
import { GATEWAY_TIMINGS, REASON_TIMEOUT_MS } from './gateway.js';
import { gatewayReadWaits } from './read-waits.js';

describe('how long a gateway read waits for a connection', () => {
  it('is never longer than the gateway waits for the read', () => {
    expect(gatewayReadWaits(5_000)).toEqual({
      access: GATEWAY_TIMINGS.loadMs,
      reason: REASON_TIMEOUT_MS,
    });
  });

  it('is never longer than the connect timeout', () => {
    expect(gatewayReadWaits(100)).toEqual({ access: 100, reason: 100 });
  });
});
