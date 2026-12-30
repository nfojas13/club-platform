import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveHosts } from './live-hosts.js';

let now = 0;

beforeEach(() => {
  now = 1_000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('live hosts', () => {
  it('knows a second boot only while the PC is connected', () => {
    const live = new LiveHosts();
    expect(live.isAnotherBoot('d', 'b')).toBe(false);
    live.connected('d', 'a');
    expect(live.isAnotherBoot('d', 'a')).toBe(false);
    expect(live.isAnotherBoot('d', 'b')).toBe(true);
    live.disconnected('d');
    expect(live.isAnotherBoot('d', 'b')).toBe(false);
  });

  it('counts a socket only within 30 s of the last ping answer or heartbeat', () => {
    const live = new LiveHosts();
    live.connected('d', 'a');
    now += 30_000;
    expect(live.isAnotherBoot('d', 'b')).toBe(true);
    now += 1;
    expect(live.isAnotherBoot('d', 'b')).toBe(false);
    live.heard('d');
    now += 30_000;
    expect(live.isAnotherBoot('d', 'b')).toBe(true);
    now += 1;
    expect(live.isAnotherBoot('d', 'b')).toBe(false);
    live.heard('unknown');
    expect(live.isAnotherBoot('unknown', 'b')).toBe(false);
  });

  it('ignores the close and the heartbeat of a replaced socket', () => {
    const live = new LiveHosts();
    live.connected('d', 'a', 'old');
    live.connected('d', 'b', 'new');
    live.disconnected('d', 'old');
    live.disconnected('d');
    expect(live.isAnotherBoot('d', 'a')).toBe(true);
    now += 30_000;
    live.heard('d', 'old');
    live.heard('d');
    now += 1;
    expect(live.isAnotherBoot('d', 'a')).toBe(false);
    live.heard('d', 'new');
    expect(live.isAnotherBoot('d', 'a')).toBe(true);
    live.disconnected('d', 'new');
    expect(live.isAnotherBoot('d', 'a')).toBe(false);
  });
});
