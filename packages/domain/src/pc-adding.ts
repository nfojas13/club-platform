/*
 * The rules of adding a PC (ADR 0023): which MAC addresses are usable, which number and name a new
 * seat gets, and how client versions compare. Pure.
 */

export const MIN_STATION_NUMBER = 1;
export const MAX_STATION_NUMBER = 9999;

const MAC_ADDRESS = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

/**
 * Whether an address can name one PC: written `aa:bb:cc:dd:ee:ff`, not all zero, and not a group
 * address (the low bit of the first byte marks multicast, and broadcast is one of them).
 */
export function isUsableMacAddress(address: string): boolean {
  if (!MAC_ADDRESS.test(address) || address === '00:00:00:00:00:00') return false;
  return (Number.parseInt(address.slice(0, 2), 16) & 1) === 0;
}

/** The number that ends a computer name (`GAME-PC-07` gives 7), if it can be a seat number. */
export function numberFromComputerName(name: string | undefined): number | undefined {
  const digits = /\d+$/.exec(name ?? '')?.[0];
  if (digits === undefined) return undefined;
  const value = Number(digits);
  return value >= MIN_STATION_NUMBER && value <= MAX_STATION_NUMBER ? value : undefined;
}

/**
 * The number of a new seat: the one ending the computer name if it is free, otherwise the lowest
 * free one. Undefined when every number is taken.
 */
export function chooseStationNumber(
  computerName: string | undefined,
  taken: ReadonlySet<number>,
): number | undefined {
  const wanted = numberFromComputerName(computerName);
  if (wanted !== undefined && !taken.has(wanted)) return wanted;
  for (let number = MIN_STATION_NUMBER; number <= MAX_STATION_NUMBER; number++) {
    if (!taken.has(number)) return number;
  }
  return undefined;
}

/** The name of a new seat: the computer name, or `PC-nn`. */
export function newStationName(computerName: string | undefined, number: number): string {
  return computerName ?? `PC-${String(number).padStart(2, '0')}`;
}

/** Compares dotted client versions number by number; a missing part is 0. */
export function compareClientVersions(a: string, b: string): -1 | 0 | 1 {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}
