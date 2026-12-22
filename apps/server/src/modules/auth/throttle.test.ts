import { describe, expect, it } from 'vitest';
import { decideThrottle, pairWaitSeconds, type ThrottleConfig } from './throttle.js';

const config: ThrottleConfig = {
  pairMaxFailures: 5,
  pairWindowSeconds: 900,
  pairBaseWaitSeconds: 30,
  pairMaxWaitSeconds: 900,
  userMaxFailures: 50,
  userWindowSeconds: 3600,
  ipMaxFailures: 200,
  ipWindowSeconds: 900,
  ipRefuseFailures: 1000,
  delayMs: 5000,
};
const now = new Date('2026-12-22T10:00:00Z');
const secondsAgo = (s: number) => new Date(now.getTime() - s * 1000);
const stats = (over: Partial<Parameters<typeof decideThrottle>[0]> = {}) => ({
  pairFailures: 0,
  pairLastFailureAt: null,
  userFailures: 0,
  ipFailures: 0,
  ...over,
});

describe('pair wait', () => {
  it('is zero below the limit, then doubles from the base up to the maximum', () => {
    expect([0, 4, 5, 6, 7, 8, 9, 10, 40].map((n) => pairWaitSeconds(n, config))).toEqual([
      0, 0, 30, 60, 120, 240, 480, 900, 900,
    ]);
  });
});

describe('decideThrottle', () => {
  it('allows a clean start without delay', () => {
    expect(decideThrottle(stats(), config, now)).toEqual({ kind: 'allow', delayMs: 0 });
  });

  it('refuses a pair at the limit until the wait since the last failure ends', () => {
    const s = stats({ pairFailures: 5, pairLastFailureAt: secondsAgo(10) });
    expect(decideThrottle(s, config, now)).toEqual({
      kind: 'refuse',
      retryAfterSeconds: 20,
      reason: 'pair',
    });
    expect(decideThrottle({ ...s, pairLastFailureAt: secondsAgo(30) }, config, now)).toEqual({
      kind: 'allow',
      delayMs: 0,
    });
  });

  it('rounds the wait up and never answers less than one second', () => {
    const s = stats({ pairFailures: 5, pairLastFailureAt: new Date(now.getTime() - 29_999) });
    expect(decideThrottle(s, config, now)).toEqual({
      kind: 'refuse',
      retryAfterSeconds: 1,
      reason: 'pair',
    });
  });

  it('waits longer after each further failure', () => {
    const s = stats({ pairFailures: 7, pairLastFailureAt: secondsAgo(0) });
    expect(decideThrottle(s, config, now)).toEqual({
      kind: 'refuse',
      retryAfterSeconds: 120,
      reason: 'pair',
    });
  });

  it('only delays when a username has many failures over all addresses, never refuses', () => {
    expect(decideThrottle(stats({ userFailures: 49 }), config, now)).toEqual({
      kind: 'allow',
      delayMs: 0,
    });
    expect(decideThrottle(stats({ userFailures: 5000 }), config, now)).toEqual({
      kind: 'allow',
      delayMs: 5000,
    });
  });

  it('only delays when an address has many failures over all usernames, never refuses', () => {
    expect(decideThrottle(stats({ ipFailures: 200 }), config, now)).toEqual({
      kind: 'allow',
      delayMs: 5000,
    });
  });

  it('refuses cheaply when an address is far over its limit, and keeps the user band exemptable', () => {
    expect(decideThrottle(stats({ ipFailures: 1000 }), config, now)).toEqual({
      kind: 'refuse',
      retryAfterSeconds: 60,
      reason: 'ip_flood',
    });
    expect(
      decideThrottle(stats({ userFailures: 99 }), config, now, { skipUserBand: true }),
    ).toEqual({
      kind: 'allow',
      delayMs: 0,
    });
  });
});

describe('decideThrottle with the per-username band skipped (the future exemption)', () => {
  it('still refuses on the pair wait and on an address flood', () => {
    const skip = { skipUserBand: true };
    expect(
      decideThrottle(
        stats({ pairFailures: 5, pairLastFailureAt: secondsAgo(1) }),
        config,
        now,
        skip,
      ),
    ).toMatchObject({ kind: 'refuse', reason: 'pair' });
    expect(decideThrottle(stats({ ipFailures: 1000 }), config, now, skip)).toMatchObject({
      kind: 'refuse',
      reason: 'ip_flood',
    });
    expect(decideThrottle(stats({ userFailures: 500 }), config, now, skip)).toEqual({
      kind: 'allow',
      delayMs: 0,
    });
  });
});
