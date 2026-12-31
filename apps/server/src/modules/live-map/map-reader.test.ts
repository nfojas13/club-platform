import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureLogger } from '../../../test/helpers.js';
import type { MapRead, MapRequest, MapSeatRow } from '../../db/live-map-repository.js';
import { LiveHosts, LIVE_SOCKET_MS } from '../devices/index.js';
import { MapReader, SIGNAL_LIMIT_MS } from './map-reader.js';

const BRANCH = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c01';
const SEAT = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c02';
const OTHER_SEAT = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c03';
const PC = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c04';
const NOW = Date.parse('2026-12-31T06:00:00.000Z');

const seat = (overrides: Partial<MapSeatRow> = {}): MapSeatRow => ({
  stationId: SEAT,
  branchId: BRANCH,
  number: 1,
  name: 'PC 1',
  hostGroupId: null,
  serviceState: 'in_service',
  staffLocked: false,
  lockMode: 'follow_image',
  trialReleaseMinutes: null,
  retired: false,
  version: 1,
  deviceId: PC,
  deviceStatus: 'active',
  clientVersion: '1.0.0',
  duplicateLeftMs: null,
  session: null,
  ...overrides,
});

interface Sent {
  readonly type: string;
  readonly occurredAt: string;
  readonly data: { station: { status: string; duplicate: boolean } };
}

/** A reader whose reads the test holds open and answers. */
function setUp() {
  const reads: {
    request: MapRequest;
    answer: (read?: Partial<MapRead>) => Promise<unknown>;
    fail: () => Promise<unknown>;
  }[] = [];
  const sent: Sent[] = [];
  const closed: (string | undefined)[] = [];
  const subscribed = new Set([BRANCH]);
  const live = new LiveHosts();
  const reader = new MapReader({
    read: (request) =>
      new Promise<MapRead>((resolve, reject) => {
        reads.push({
          request,
          answer: (read) => {
            resolve({ now: NOW, seats: [seat()], sessions: [], ...read });
            return vi.advanceTimersByTimeAsync(0);
          },
          fail: () => {
            reject(new Error('database'));
            return vi.advanceTimersByTimeAsync(0);
          },
        });
      }),
    connected: (deviceId) => live.answers(deviceId),
    sockets: {
      mapSubscribed: (branchId) => subscribed.has(branchId),
      publishMap: (_branchId, message) => sent.push(JSON.parse(message) as Sent),
      closeMap: (branchId) => closed.push(branchId),
    },
    logger: captureLogger().logger,
  });
  live.watch((deviceId) => reader.device(deviceId));
  const signal = (stationId = SEAT, branchId = BRANCH) =>
    reader.notification(JSON.stringify({ branchId, stationId }));
  const read = (i: number) => reads[i] as (typeof reads)[number];
  return { reader, reads, read, sent, closed, subscribed, live, signal };
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('rounds', () => {
  it('never reads twice at once, and takes later changes into the next round', async () => {
    const t = setUp();
    t.signal();
    await tick();
    expect(t.reads).toHaveLength(1);
    t.signal(OTHER_SEAT);
    const map = t.reader.map(BRANCH);
    await tick(1_000);
    expect(t.reads).toHaveLength(1);
    await t.read(0).answer();
    await tick();
    expect(t.read(1).request).toMatchObject({ stationIds: [OTHER_SEAT], branchIds: [BRANCH] });
    await t.read(1).answer({ seats: [seat({ stationId: OTHER_SEAT })] });
    // The database clock stood still: the stamps rise all the same.
    expect(t.sent.map((m) => Date.parse(m.occurredAt))).toEqual([NOW, NOW + 1]);
    expect((await map).serverTime).toBe(t.sent[1]?.occurredAt);
  });

  it('does not start a round within 200 ms of the start of the last one', async () => {
    const t = setUp();
    t.signal();
    await tick();
    await t.read(0).answer();
    t.signal();
    await tick(199);
    expect(t.reads).toHaveLength(1);
    await tick(1);
    expect(t.reads).toHaveLength(2);
  });

  it('drops signals of a branch without subscribers, and what it cannot read', async () => {
    const t = setUp();
    t.subscribed.clear();
    t.signal();
    t.reader.notification('not json');
    t.reader.notification(JSON.stringify({ branchId: BRANCH }));
    await tick(1_000);
    expect(t.reads).toHaveLength(0);
  });

  it('reads the signals of a failed round again, and fails its GET', async () => {
    const t = setUp();
    t.signal();
    const map = t.reader.map(BRANCH);
    const failed = expect(map).rejects.toThrow('database');
    await tick();
    await t.read(0).fail();
    await failed;
    await tick(499);
    expect(t.reads).toHaveLength(1);
    await tick(1);
    expect(t.read(1).request).toMatchObject({ stationIds: [SEAT], branchIds: [] });
    await t.read(1).answer();
    expect(t.sent).toHaveLength(1);
  });

  it('closes the map of a branch whose signal is not served in 3 seconds', async () => {
    const t = setUp();
    t.signal();
    await tick(SIGNAL_LIMIT_MS - 1);
    expect(t.closed).toEqual([]);
    await tick(1);
    expect(t.closed).toEqual([BRANCH]);
    await tick(10_000);
    expect(t.closed).toHaveLength(1);
    expect(t.reads).toHaveLength(1);
  });

  it('watches a new signal for a seat whose last one was already overdue', async () => {
    const t = setUp();
    t.signal(OTHER_SEAT);
    await tick();
    t.signal();
    await tick(SIGNAL_LIMIT_MS);
    expect(t.closed).toHaveLength(1);
    t.signal();
    await tick(SIGNAL_LIMIT_MS);
    expect(t.closed).toHaveLength(2);
  });

  it('drops waiting signals when LISTEN is lost, and still answers a GET', async () => {
    const t = setUp();
    t.signal();
    await tick();
    t.signal(OTHER_SEAT);
    t.reader.lost();
    await t.read(0).fail();
    const map = t.reader.map(BRANCH);
    await tick(1_000);
    expect(t.read(1).request).toMatchObject({ stationIds: [], branchIds: [BRANCH] });
    await t.read(1).answer();
    await expect(map).resolves.toMatchObject({ stations: [{ status: 'offline' }] });
    await tick(10_000);
    expect(t.closed).toEqual([]);
  });

  it('closes every map and starts the stamps again when the database clock goes back', async () => {
    const t = setUp();
    t.signal();
    await tick();
    await t.read(0).answer();
    t.signal();
    await tick(200);
    await t.read(1).answer({ now: NOW - 5_000 });
    expect(t.closed).toEqual([undefined]);
    expect(t.sent[1]?.occurredAt).toBe(new Date(NOW - 5_000).toISOString());
  });
});

describe('changes that no commit makes', () => {
  /** Answers every read that is open with the seat. */
  async function served(t: ReturnType<typeof setUp>, row = seat()) {
    await tick(200);
    await t.reads.at(-1)?.answer({ seats: [row] });
    return t.sent.at(-1)?.data.station;
  }

  it('reports a PC that connects, goes silent, answers again and disconnects', async () => {
    const t = setUp();
    const check = setInterval(() => t.live.check(), 500);
    t.live.connected(PC, 'boot', 'socket');
    expect(await served(t)).toMatchObject({ status: 'idle' });
    await tick(LIVE_SOCKET_MS + 500);
    expect(await served(t)).toMatchObject({ status: 'offline' });
    expect(t.reads).toHaveLength(2);
    t.live.heard(PC, 'socket');
    await tick(500);
    expect(await served(t)).toMatchObject({ status: 'idle' });
    t.live.disconnected(PC, 'socket');
    expect(await served(t)).toMatchObject({ status: 'offline' });
    await tick(5_000);
    expect(t.reads).toHaveLength(4);
    clearInterval(check);
  });

  it('reads a seat again when the duplicate mark of its PC ends', async () => {
    const t = setUp();
    t.signal();
    expect(await served(t, seat({ duplicateLeftMs: 60_000 }))).toMatchObject({ duplicate: true });
    await tick(59_000);
    expect(t.reads).toHaveLength(1);
    await tick(1_100);
    expect(t.read(1).request).toMatchObject({ deviceIds: [PC] });
    await t.read(1).answer({ seats: [seat({ duplicateLeftMs: -1 })] });
    expect(t.sent.at(-1)?.data.station).toMatchObject({ duplicate: false });
    await tick(120_000);
    expect(t.reads).toHaveLength(2);
  });
});
