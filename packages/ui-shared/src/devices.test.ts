import { describe, expect, it } from 'vitest';
import { compareDevices, deviceActions } from './devices.js';

describe('added PCs', () => {
  it.each([
    ['active', 's1', ['replace', 'block', 'remove']],
    ['active', undefined, ['block', 'remove']],
    ['blocked', 's1', ['allow', 'remove']],
    ['removed', undefined, ['allow']],
  ] as const)('offers for a %s PC on seat %s', (status, stationId, actions) => {
    expect(deviceActions({ status, ...(stationId ? { stationId } : {}) })).toEqual(actions);
  });

  it('lists by seat number, then the PCs without a seat, newest first', () => {
    const pcs = [
      { addedAt: '2027-01-01T00:00:00Z' },
      { stationNumber: 10, addedAt: '2027-01-01T00:00:00Z' },
      { addedAt: '2027-01-02T00:00:00Z' },
      { stationNumber: 2, addedAt: '2027-01-03T00:00:00Z' },
    ];
    expect(
      pcs.sort(compareDevices).map((pc) => [pc.stationNumber, pc.addedAt.slice(8, 10)]),
    ).toEqual([
      [2, '03'],
      [10, '01'],
      [undefined, '02'],
      [undefined, '01'],
    ]);
  });
});
