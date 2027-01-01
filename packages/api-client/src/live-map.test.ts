import type { KnownEvent, LiveMap, LiveStation, SessionStatus } from '@club/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from './errors.js';
import { createLiveMap, minutesUsed } from './live-map.js';

const BRANCH = 'branch-1';
const at = (seconds: number) => new Date(Date.UTC(2027, 0, 1, 6, 0, seconds)).toISOString();

const seat = (number: number, more: Partial<LiveStation> = {}): LiveStation => ({
  stationId: `s${number}`,
  number,
  name: `PC ${number}`,
  status: 'idle',
  lockMode: 'follow_image',
  staffLocked: false,
  blocked: false,
  duplicate: false,
  version: 1,
  ...more,
});
const session = (version: number, status: SessionStatus = 'active') => ({
  id: 'x',
  customerKind: 'member' as const,
  displayName: 'Ana',
  status,
  startedAt: at(0),
  version,
});

const stationEvent = (station: LiveStation, seconds: number, removed = false): KnownEvent => ({
  id: 'e',
  type: 'station.updated',
  v: 1,
  branchId: BRANCH,
  occurredAt: at(seconds),
  data: { station, removed },
});
const sessionEvent = (version: number, displayName: string): KnownEvent => ({
  id: 'e',
  type: 'session.updated',
  v: 1,
  branchId: BRANCH,
  occurredAt: at(20),
  data: { sessionId: 'x', stationId: 's1', startedAt: at(0), version, displayName },
});

let answers: ((map: LiveMap | Error) => void)[];
let time: number;

beforeEach(() => {
  vi.useFakeTimers();
  answers = [];
  time = 0;
});
afterEach(() => vi.useRealTimers());

function make() {
  return createLiveMap({
    branchId: BRANCH,
    monotonic: () => time,
    load: () =>
      new Promise<LiveMap>((resolve, reject) => {
        answers.push((answer) => (answer instanceof Error ? reject(answer) : resolve(answer)));
      }),
  });
}

/** Answers the latest load, or the one at `index`. */
async function answer(stations: LiveStation[], seconds = 10, index = answers.length - 1) {
  answers[index]?.({ serverTime: at(seconds), stations });
  await vi.advanceTimersByTimeAsync(0);
}

const statuses = (map: ReturnType<typeof make>) =>
  map.getSnapshot().stations?.map((station) => station.status);

it('applies on top of the map only the events later than its serverTime, also buffered ones', async () => {
  const map = make();
  map.resync();
  map.event(stationEvent(seat(1, { status: 'locked' }), 10));
  map.event(stationEvent(seat(2, { status: 'offline' }), 11));
  await answer([seat(2), seat(1)]);
  expect(statuses(map)).toEqual(['idle', 'offline']);
  expect(map.getSnapshot()).toMatchObject({ synced: true, lost: false });
});

it('takes the newest occurredAt although the version is the same', async () => {
  const map = make();
  map.resync();
  await answer([seat(1)]);
  map.event(stationEvent(seat(1, { status: 'offline' }), 13));
  map.event(stationEvent(seat(1, { status: 'locked' }), 12));
  expect(statuses(map)).toEqual(['offline']);
});

it('removes a seat, adds a new one and ignores another branch', async () => {
  const map = make();
  map.resync();
  await answer([seat(1)]);
  map.event(stationEvent(seat(2), 11));
  map.event({ ...stationEvent(seat(3), 11), branchId: 'other' });
  map.event(stationEvent(seat(1), 12, true));
  expect(map.getSnapshot().stations?.map((station) => station.number)).toEqual([2]);
});

it('ignores a session.updated that is not newer than what is shown', async () => {
  const map = make();
  map.resync();
  await answer([seat(1, { status: 'in_use', session: session(3) })]);
  map.event(sessionEvent(3, 'Old'));
  expect(map.getSnapshot().stations?.[0]?.session?.displayName).toBe('Ana');
  map.event(sessionEvent(4, 'Bea'));
  expect(map.getSnapshot().stations?.[0]?.session).toMatchObject({
    displayName: 'Bea',
    version: 4,
  });
});

it('is out of date while disconnected and replaces the whole map after reconnecting', async () => {
  const map = make();
  map.start();
  await answer([seat(1)]);
  // Shown, but not live before the subscription is confirmed.
  expect(map.getSnapshot()).toMatchObject({ synced: false, lost: false });
  map.resync();
  await answer([seat(1), seat(2)]);
  map.connection('offline');
  expect(map.getSnapshot()).toMatchObject({ synced: false, lost: true });
  map.connection('connecting');
  map.resync();
  expect(map.getSnapshot().synced).toBe(false);
  await answer([seat(3)]);
  expect(map.getSnapshot()).toMatchObject({ synced: true, lost: false });
  expect(map.getSnapshot().stations?.map((station) => station.number)).toEqual([3]);
});

it('drops the answer of an older load that arrives late', async () => {
  const map = make();
  map.resync();
  map.resync();
  await answer([seat(2)]);
  await answer([seat(1)], 9, 0);
  expect(map.getSnapshot().stations?.map((station) => station.number)).toEqual([2]);
});

it('is not live while the server refuses the topic', async () => {
  const map = make();
  map.resync();
  await answer([seat(1)]);
  map.refuse();
  // Dropped at once, and shown again only as far as the server still gives it over REST.
  expect(map.getSnapshot()).toMatchObject({ stations: undefined, synced: false, refused: true });
  await answer([seat(1)]);
  expect(map.getSnapshot()).toMatchObject({ synced: false, refused: true });
  expect(map.getSnapshot().stations).toHaveLength(1);
  // Refused once more, and the map cannot be read: nothing is kept.
  map.refuse();
  expect(map.getSnapshot().stations).toHaveLength(1);
  answers.at(-1)?.(new Error('offline'));
  await vi.advanceTimersByTimeAsync(0);
  expect(map.getSnapshot().stations).toBeUndefined();
  // Confirmed and loaded again.
  map.resync();
  await answer([seat(1)]);
  expect(map.getSnapshot()).toMatchObject({ synced: true, refused: false });
});

it('drops the seats on a 403, and keeps them when the load fails otherwise', async () => {
  const map = make();
  map.resync();
  await answer([seat(1)]);
  map.connection('offline');
  map.resync();
  answers.at(-1)?.(new Error('offline'));
  await vi.advanceTimersByTimeAsync(0);
  expect(map.getSnapshot().stations).toHaveLength(1);
  void map.reload();
  answers.at(-1)?.(new ApiError(403, undefined));
  await vi.advanceTimersByTimeAsync(0);
  expect(map.getSnapshot().stations).toBeUndefined();
});

it('tries a failed load again, but not one the server refused', async () => {
  const map = make();
  map.resync();
  answers[0]?.(new Error('offline'));
  await vi.advanceTimersByTimeAsync(5000);
  expect(answers).toHaveLength(2);
  answers[1]?.(new ApiError(403, undefined));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(answers).toHaveLength(2);
});

it('counts time from the server clock, advanced by the monotonic one only', async () => {
  const map = make();
  map.resync();
  await answer([seat(1)], 125);
  // The wall clock says nothing.
  vi.setSystemTime(new Date('2031-01-01T00:00:00Z'));
  expect(minutesUsed(at(0), map.serverNow()!)).toBe(2);
  time += 60_000;
  expect(minutesUsed(at(0), map.serverNow()!)).toBe(3);
  expect(minutesUsed(at(500), map.serverNow()!)).toBe(0);
});
