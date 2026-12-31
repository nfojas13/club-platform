import { describe, expect, it } from 'vitest';
import { mapStatus, type SeatFacts } from './map-status.js';

const seat = (facts: Partial<SeatFacts> = {}): SeatFacts => ({
  serviceState: 'in_service',
  connected: true,
  staffLocked: false,
  ...facts,
});

describe('mapStatus', () => {
  it.each([
    ['idle', seat()],
    ['locked', seat({ staffLocked: true })],
    ['in_use', seat({ session: 'active', staffLocked: true })],
    ['in_use', seat({ session: 'suspended' })],
    // A PC that dropped a moment ago keeps its session in use until it is pending.
    ['in_use', seat({ session: 'active', connected: false })],
    ['connection_lost', seat({ session: 'pending', connected: false })],
    ['connection_lost', seat({ session: 'pending', staffLocked: true })],
    ['offline', seat({ connected: false, staffLocked: true })],
    ['maintenance', seat({ serviceState: 'maintenance', connected: false, session: 'pending' })],
    ['out_of_order', seat({ serviceState: 'out_of_order', session: 'active' })],
  ])('is %s for %o', (status, facts) => {
    expect(mapStatus(facts)).toBe(status);
  });
});
