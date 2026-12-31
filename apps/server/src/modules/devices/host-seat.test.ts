import { describe, expect, it } from 'vitest';
import type { HostSeat } from '../../db/host-repository.js';
import { seatMessages } from './host-seat.js';

const session = {
  sessionId: 'session',
  bootId: 'this-boot',
  customerKind: 'member' as const,
  displayName: 'Juan',
  startedAt: '2026-12-31T01:00:00Z',
};

const seat: HostSeat = {
  serverTime: '2026-12-31T02:00:00Z',
  stationId: 'station',
  stationNumber: 7,
  stationName: 'PC-07',
  lockMode: 'follow_image',
  guestSignInEnabled: true,
  offlineTimeoutSeconds: 180,
  staffLocked: false,
  maintenance: false,
  session,
};

describe('the messages of a seat', () => {
  it('rule-01 shows the session of this boot id only, without its boot id', () => {
    const shown = {
      sessionId: 'session',
      customerKind: 'member',
      displayName: 'Juan',
      startedAt: '2026-12-31T01:00:00Z',
    };
    expect(seatMessages(seat, 'this-boot').state.session).toEqual(shown);
    expect(seatMessages(seat, 'another-boot').state).toEqual({
      serverTime: seat.serverTime,
      staffLocked: false,
      maintenance: false,
    });
  });

  it('sends only the settings of the contract, whatever else the row carries', () => {
    const extra = { ...seat, trialReleaseMinutes: 15, staffCodeHash: 'secret' } as HostSeat;
    const { config, state } = seatMessages(extra, 'this-boot');
    expect(Object.keys(config).sort()).toEqual([
      'guestSignInEnabled',
      'lockMode',
      'offlineTimeoutSeconds',
      'stationId',
      'stationName',
      'stationNumber',
      'trialReleaseMinutes',
    ]);
    expect(state).not.toHaveProperty('staffCodeHash');
  });

  it('keeps state and settings apart, and the time out of what counts as a change', () => {
    const first = seatMessages(seat, 'this-boot');
    const later = seatMessages({ ...seat, serverTime: '2026-12-31T03:00:00Z' }, 'this-boot');
    expect(later.stateKey).toBe(first.stateKey);
    expect(first.config).toEqual({
      stationId: 'station',
      stationNumber: 7,
      stationName: 'PC-07',
      lockMode: 'follow_image',
      guestSignInEnabled: true,
      offlineTimeoutSeconds: 180,
    });
  });
});
