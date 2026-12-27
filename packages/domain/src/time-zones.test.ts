import { describe, expect, it } from 'vitest';
import { isListableTimeZone, listedTimeZones } from './time-zones.js';

describe('listed time zones', () => {
  it('offers current names and UTC, sorted, each once', () => {
    expect(listedTimeZones(['Asia/Manila', 'UTC', 'Asia/Kolkata', 'Africa/Cairo'])).toEqual([
      'Africa/Cairo',
      'Asia/Kolkata',
      'Asia/Manila',
      'UTC',
    ]);
    expect(listedTimeZones([])).toEqual(['UTC']);
  });

  it.each([
    'Asia/Calcutta',
    'America/Coral_Harbour',
    'US/Pacific',
    'Europe/Kiev',
    'Etc/Zulu',
    'Factory',
    'posixrules',
    'PST8PDT',
    'Asia/Gotham',
  ])('leaves out %s', (name) => {
    expect(isListableTimeZone(name)).toBe(false);
    expect(listedTimeZones([name])).toEqual(['UTC']);
  });

  it.each(['Arctic/Longyearbyen', 'Europe/Vatican', 'Etc/GMT+8', 'Etc/UTC'])('keeps %s', (name) => {
    expect(isListableTimeZone(name)).toBe(true);
  });
});

// P1-37: the old names the web app used to correct itself are now left to this list.
describe('P1-37 old names that browsers still list', () => {
  it.each([
    ['Africa/Asmera', 'Africa/Asmara'],
    ['America/Buenos_Aires', 'America/Argentina/Buenos_Aires'],
    ['America/Catamarca', 'America/Argentina/Catamarca'],
    ['America/Cordoba', 'America/Argentina/Cordoba'],
    ['America/Godthab', 'America/Nuuk'],
    ['America/Indianapolis', 'America/Indiana/Indianapolis'],
    ['America/Jujuy', 'America/Argentina/Jujuy'],
    ['America/Louisville', 'America/Kentucky/Louisville'],
    ['America/Mendoza', 'America/Argentina/Mendoza'],
    ['Asia/Calcutta', 'Asia/Kolkata'],
    ['Asia/Katmandu', 'Asia/Kathmandu'],
    ['Asia/Rangoon', 'Asia/Yangon'],
    ['Asia/Saigon', 'Asia/Ho_Chi_Minh'],
    ['Atlantic/Faeroe', 'Atlantic/Faroe'],
    ['Europe/Kiev', 'Europe/Kyiv'],
    ['Pacific/Enderbury', 'Pacific/Kanton'],
    ['Pacific/Ponape', 'Pacific/Pohnpei'],
    ['Pacific/Truk', 'Pacific/Chuuk'],
  ])('lists %s only as %s', (old, current) => {
    expect(listedTimeZones([old, current])).toEqual(['UTC', current].sort());
  });
});
