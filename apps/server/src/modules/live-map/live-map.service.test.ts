import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureLogger } from '../../../test/helpers.js';
import type { Database } from '../../db/index.js';
import { LiveHosts, LIVE_SOCKET_MS } from '../devices/index.js';
import { MapChannel } from '../realtime/index.js';
import { LiveMapService } from './live-map.service.js';

const BRANCH = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c01';
const PC = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c04';
const SEAT = {
  stationId: '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c02',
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
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('notices a PC that goes silent without closing, by its own check', async () => {
  // Each round asks for the clock and then for the seats.
  let queries = 0;
  const execute = () =>
    Promise.resolve({ rows: queries++ % 2 === 0 ? [{ now: String(Date.now()) }] : [SEAT] });
  const database = {
    withTransaction: (_options: unknown, work: (tx: unknown) => unknown) =>
      work({ db: { execute } }),
  } as unknown as Database;
  const statuses: string[] = [];
  const channel = new MapChannel();
  channel.bind({
    mapSubscribed: () => true,
    publishMap: (_branchId, message) =>
      statuses.push(
        (JSON.parse(message) as { data: { station: { status: string } } }).data.station.status,
      ),
    closeMap: () => undefined,
  });
  const live = new LiveHosts();
  const service = new LiveMapService(database, live, channel, captureLogger().logger);
  service.onModuleInit();

  live.connected(PC, 'boot', 'socket');
  await vi.advanceTimersByTimeAsync(1_000);
  expect(statuses).toEqual(['idle']);
  // Nothing is called any more: no close, no commit.
  await vi.advanceTimersByTimeAsync(LIVE_SOCKET_MS);
  expect(statuses).toEqual(['idle', 'offline']);
  service.onModuleDestroy();
});
