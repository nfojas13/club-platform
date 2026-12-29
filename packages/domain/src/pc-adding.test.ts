import { describe, expect, it } from 'vitest';
import {
  chooseStationNumber,
  compareClientVersions,
  isUsableMacAddress,
  newStationName,
  numberFromComputerName,
} from './pc-adding.js';

describe('isUsableMacAddress', () => {
  it.each(['02:00:00:00:00:01', 'aa:bb:cc:dd:ee:ff', '00:00:00:00:00:02'])('takes %s', (mac) => {
    expect(isUsableMacAddress(mac)).toBe(true);
  });

  it.each([
    '00:00:00:00:00:00',
    'ff:ff:ff:ff:ff:ff',
    '01:00:5e:00:00:01',
    '33:33:00:00:00:01',
    'AA:BB:CC:DD:EE:FF',
    'aa-bb-cc-dd-ee-ff',
    'aa:bb:cc:dd:ee',
  ])('refuses %s', (mac) => {
    expect(isUsableMacAddress(mac)).toBe(false);
  });
});

describe('station number and name of a new PC', () => {
  it.each([
    ['PC-07', 7],
    ['seat12', 12],
    ['RACK2-PC031', 31],
    ['9999', 9999],
    ['PC', undefined],
    ['PC-0', undefined],
    ['PC-10000', undefined],
    [undefined, undefined],
  ])('%s ends with %s', (name, number) => {
    expect(numberFromComputerName(name)).toBe(number);
  });

  it('takes the number of the name if free, else the lowest free one', () => {
    expect(chooseStationNumber('PC-05', new Set([1, 2]))).toBe(5);
    expect(chooseStationNumber('PC-02', new Set([1, 2]))).toBe(3);
    expect(chooseStationNumber('PC', new Set())).toBe(1);
    expect(
      chooseStationNumber('PC', new Set(Array.from({ length: 9999 }, (_, i) => i + 1))),
    ).toBeUndefined();
  });

  it('names a seat after the computer, or PC-nn', () => {
    expect(newStationName('GAMER-1', 4)).toBe('GAMER-1');
    expect(newStationName(undefined, 4)).toBe('PC-04');
    expect(newStationName(undefined, 123)).toBe('PC-123');
  });
});

describe('compareClientVersions', () => {
  it('compares number by number', () => {
    expect(compareClientVersions('2.3.0', '2.10.0')).toBe(-1);
    expect(compareClientVersions('2.3.0', '2.3.0.0')).toBe(0);
    expect(compareClientVersions('3.0.0', '2.99.99')).toBe(1);
  });
});
