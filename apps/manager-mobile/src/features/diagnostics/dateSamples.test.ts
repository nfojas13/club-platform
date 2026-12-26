import { describe, expect, it } from 'vitest';
import { dateSamples } from './dateSamples';

describe('date samples', () => {
  it('formats known zones and reports an unknown one without crashing', () => {
    const samples = dateSamples('en');
    expect(samples[0]).toEqual({ timeZone: 'Asia/Manila', text: 'Jan 1, 2027, 12:05 AM' });
    expect(samples.at(-1)).toEqual({ timeZone: 'Mars/Olympus_Mons', text: 'RangeError' });
  });
});
