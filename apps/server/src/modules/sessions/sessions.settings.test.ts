import { describe, expect, it } from 'vitest';
import { resolveSettings } from './sessions.module.js';

describe('session settings', () => {
  it('defaults to 7 days idle, 30 days absolute, grace 5 s web and 10 s mobile, 5 s between rotations, no cache', () => {
    expect(resolveSettings()).toEqual({
      idleSeconds: 604800,
      absoluteSeconds: 2592000,
      graceSeconds: { manager_web: 5, manager_mobile: 10 },
      minRotationSeconds: 5,
      authCacheMs: 0,
      allowedOrigins: [],
    });
  });

  it('sets the grace of one app and keeps the other default', () => {
    expect(resolveSettings({ graceSeconds: { manager_web: 0 } }).graceSeconds).toEqual({
      manager_web: 0,
      manager_mobile: 10,
    });
    expect(resolveSettings({ graceSeconds: { manager_mobile: 30 } }).graceSeconds).toEqual({
      manager_web: 5,
      manager_mobile: 30,
    });
  });

  it.each([
    { graceSeconds: { manager_web: 31 } },
    { graceSeconds: { manager_mobile: 31 } },
    { graceSeconds: { manager_mobile: 60 } },
    { graceSeconds: { manager_web: -1 } },
    { graceSeconds: { manager_web: 1.5 } },
    { minRotationSeconds: -1 },
    { minRotationSeconds: 3601 },
    { authCacheMs: 5001 },
    { idleSeconds: 0 },
    { idleSeconds: 40 * 24 * 3600 },
    { absoluteSeconds: 1.5 },
    { allowedOrigins: ['https://a.com/x'] },
  ])('refuses %j at start-up', (bad) => {
    expect(() => resolveSettings(bad)).toThrow();
  });
});
