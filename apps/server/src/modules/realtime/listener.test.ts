import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { captureLogger } from '../../../test/helpers.js';
import { RealtimeListener, type ListenClient } from '../../db/realtime.js';

class FakeClient extends EventEmitter {
  healthy = true;
  connect = () => Promise.resolve();
  query = () => (this.healthy ? Promise.resolve() : Promise.reject(new Error('dead')));
  end = () => Promise.resolve();
}

afterEach(() => vi.useRealTimers());

it('notices a lost or silent connection and connects again', async () => {
  vi.useFakeTimers();
  const clients: FakeClient[] = [];
  const seen: string[] = [];
  const listener = new RealtimeListener(
    () => {
      clients.push(new FakeClient());
      return clients.at(-1) as unknown as ListenClient;
    },
    {
      up: () => seen.push('up'),
      down: () => seen.push('down'),
      notification: (payload) => seen.push(payload),
    },
    captureLogger().logger,
    { pingMs: 100, minBackoffMs: 10, maxBackoffMs: 20 },
  );
  await listener.start();
  clients[0]?.emit('notification', { channel: 'club_realtime', payload: 'one' });
  clients[0]?.emit('error', new Error('gone'));
  await vi.advanceTimersByTimeAsync(10);
  // A connection that was given up delivers nothing.
  clients[0]?.emit('notification', { channel: 'club_realtime', payload: 'late' });
  (clients[1] as FakeClient).healthy = false;
  await vi.advanceTimersByTimeAsync(130);
  await listener.stop();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(seen).toEqual(['up', 'one', 'down', 'up', 'down', 'up']);
  expect(clients).toHaveLength(3);
});
