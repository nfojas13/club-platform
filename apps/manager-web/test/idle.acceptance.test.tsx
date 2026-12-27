/**
 * P1-38 acceptance tests of the web app, written from the criteria of docs/PLAN.md and ADR 0021.
 * The stand-in server follows the contract: idle time goes down by its own clock, only a signal
 * restores it, and a session past it is refused. Only the check "did the browser make this event"
 * is replaced, because the events of a test are never trusted.
 */
import type { FetchLike, SessionChannel } from '@club/api-client';
import { resources } from '@club/ui-shared';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app/App';
import { routes } from '../src/app/routes';
import { createWebClient } from '../src/auth/client';
import { AuthStore } from '../src/auth/store';

vi.mock('../src/idle/input', () => ({ isRealInput: () => true }));

const { auth: en } = resources.en;

const LIMIT = 1800;

const operator = {
  id: 'ana',
  username: 'ana',
  displayName: 'Ana',
  mustChangePassword: false,
  sessionId: 's',
  organization: { name: 'Club', currency: 'PHP', timeZone: 'Asia/Manila', defaultLocale: 'en-PH' },
  branches: [],
  permissions: [],
};

function standIn() {
  const server = {
    applies: true,
    live: true,
    offline: false,
    last: Date.now(),
    /** Every request, with the second of the run it arrived in. */
    calls: [] as { key: string; at: number }[],
    started: Date.now(),
    count: (key: string) => server.calls.filter((call) => call.key === key).length,
    signals: () => server.count('POST /auth/activity'),
    signalTimes: () => server.calls.filter((c) => c.key === 'POST /auth/activity').map((c) => c.at),
    fetch: (async (url, init) => {
      await Promise.resolve();
      const key = `${init.method} ${url.replace('/api/v1', '')}`;
      server.calls.push({ key, at: (Date.now() - server.started) / 1000 });
      if (server.offline) throw new TypeError('offline');
      const elapsed = (Date.now() - server.last) / 1000;
      if (server.applies && elapsed >= LIMIT + 60) server.live = false;
      const answer = (): [number, unknown] => {
        if (!server.live) {
          return key === 'POST /auth/refresh'
            ? [401, { code: 'refresh_token_invalid', status: 401 }]
            : [401, { code: 'unauthenticated', status: 401 }];
        }
        if (key === 'POST /auth/refresh') {
          const accessToken = `h.${btoa(JSON.stringify({ sid: 's' }))}.s`;
          return [200, { accessToken, accessTokenExpiresAt: '2030-01-01T00:00:00Z' }];
        }
        if (key === 'GET /auth/me') return [200, operator];
        if (key === 'POST /auth/activity') server.last = Date.now();
        const remainingSeconds = Math.floor(LIMIT + 60 - (Date.now() - server.last) / 1000);
        return [
          200,
          {
            applies: server.applies,
            timeoutSeconds: LIMIT,
            ...(server.applies ? { remainingSeconds: Math.max(0, remainingSeconds) } : {}),
          },
        ];
      };
      const [status, body] = answer();
      return {
        status,
        headers: { get: () => null },
        text: () => Promise.resolve(JSON.stringify(body)),
      };
    }) satisfies FetchLike,
  };
  return server;
}

/** The channel between tabs of one browser: a message reaches every tab but its sender. */
function browser() {
  const listeners: ((message: unknown) => void)[] = [];
  return (): SessionChannel => {
    let own: (message: unknown) => void;
    return {
      post: (message) =>
        listeners.filter((other) => other !== own).forEach((other) => other(message)),
      listen: (listener) => {
        own = listener;
        listeners.push(listener);
      },
    };
  };
}

/** Other parts of the app that use BroadcastChannel reach the other tabs at once. */
class Tabs {
  static open: Tabs[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) {
    Tabs.open.push(this);
  }
  postMessage(data: unknown) {
    for (const other of Tabs.open) {
      if (other !== this && other.name === this.name) other.onmessage?.({ data });
    }
  }
  close() {
    Tabs.open = Tabs.open.filter((other) => other !== this);
  }
}

beforeEach(() => {
  Tabs.open = [];
  vi.useFakeTimers();
  vi.stubGlobal('BroadcastChannel', Tabs);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pass = (seconds: number) => act(() => vi.advanceTimersByTimeAsync(seconds * 1000));

function openTab(server: ReturnType<typeof standIn>, channel?: SessionChannel) {
  const store = new AuthStore(
    createWebClient({
      fetch: server.fetch,
      auth: { platform: 'web', lock: (work) => work(), ...(channel ? { channel } : {}) },
    }),
  );
  void store.start();
  return render(<App router={createMemoryRouter(routes)} auth={store} />);
}

async function signedIn(server: ReturnType<typeof standIn>) {
  const view = openTab(server);
  await pass(1);
  expect(shown()).toBe('app');
  return view;
}

const shown = (root: HTMLElement = document.body) =>
  within(root).queryByRole('button', { name: en.signIn }) === null ? 'app' : 'sign-in';
const warning = () => screen.queryByRole('dialog', { name: en.stillThereTitle });
const saysWhy = (root: HTMLElement = document.body) =>
  (root.textContent ?? '').includes(en.idleSignedOut);

const key = () => fireEvent.keyDown(document.body, { key: 'a' });
const click = () => fireEvent.pointerDown(document.body);

describe('P1-38 what sends the activity signal', () => {
  it('real keyboard or pointer input sends it at most once in 60 seconds', async () => {
    const server = standIn();
    await signedIn(server);
    for (let second = 0; second < 180; second += 1) {
      key();
      click();
      await pass(1);
    }
    const times = server.signalTimes();
    expect(times).toHaveLength(3);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(60);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(60);
  });

  it('loading, timers, background checks, focus, visibility change, scroll and reconnect send none', async () => {
    const server = standIn();
    await signedIn(server);
    for (let minute = 0; minute < 10; minute += 1) {
      fireEvent.focus(window);
      fireEvent(window, new Event('online'));
      fireEvent(document, new Event('visibilitychange'));
      fireEvent.scroll(window);
      await pass(60);
    }
    expect(server.count('GET /auth/activity')).toBeGreaterThan(1);
    expect(server.signals()).toBe(0);
  });

  it('a failed signal is retried on later input, at most every 5 seconds, not by itself', async () => {
    const server = standIn();
    await signedIn(server);
    server.offline = true;
    key();
    await pass(1);
    expect(server.signals()).toBe(1);
    await pass(30);
    expect(server.signals()).toBe(1);
    for (let tenth = 0; tenth < 100; tenth += 1) {
      key();
      await pass(0.1);
    }
    expect(server.signals()).toBeGreaterThanOrEqual(2);
    expect(server.signals()).toBeLessThanOrEqual(4);
    server.offline = false;
    await pass(5);
    const before = server.signals();
    key();
    await pass(1);
    expect(server.signals()).toBe(before + 1);
    key();
    await pass(10);
    key();
    await pass(1);
    expect(server.signals()).toBe(before + 1);
  });
});

describe('P1-38 a person who keeps using the app', () => {
  it('with input only just before each minute ends is not signed out and sees no warning', async () => {
    const server = standIn();
    await signedIn(server);
    key();
    let warned = false;
    for (let minute = 0; minute < 75; minute += 1) {
      await pass(59);
      key();
      await pass(1);
      warned ||= warning() !== null;
    }
    expect(warned).toBe(false);
    expect(shown()).toBe('app');
    expect(server.live).toBe(true);
  }, 60_000);

  it('is not signed out before the limit after input that the 60-second throttle swallowed', async () => {
    const server = standIn();
    await signedIn(server);
    key();
    await pass(59);
    key();
    expect(server.signals()).toBe(1);
    await pass(LIMIT - 1);
    expect(shown()).toBe('app');
    expect(server.live).toBe(true);
  });
});

describe('P1-38 the warning', () => {
  it('asks the server first, then shows "Still there?" with a minute left', async () => {
    const server = standIn();
    await signedIn(server);
    await pass(LIMIT - 3);
    expect(warning()).toBeNull();
    const reads = server.count('GET /auth/activity');
    await pass(5);
    expect(server.count('GET /auth/activity')).toBeGreaterThan(reads);
    expect(warning()).not.toBeNull();
  });

  it.each([
    ['a key', key],
    ['a click', click],
    ['its button', () => fireEvent.click(screen.getByRole('button', { name: en.stillThereStay }))],
  ])('%s keeps the session, even just after an earlier signal', async (_name, act_) => {
    const server = standIn();
    await signedIn(server);
    await pass(LIMIT + 5);
    expect(warning()).not.toBeNull();
    act_();
    await pass(1);
    expect(warning()).toBeNull();
    expect(server.signals()).toBe(1);
    await pass(LIMIT - 30);
    expect(shown()).toBe('app');
    expect(server.live).toBe(true);
  });

  it('is not shown when another tab was used', async () => {
    const server = standIn();
    await signedIn(server);
    await pass(LIMIT - 100);
    // Another tab of the same session signals: the server knows, this tab is not told.
    server.last = Date.now();
    await pass(200);
    expect(warning()).toBeNull();
    expect(shown()).toBe('app');
  });
});

describe('P1-38 at zero', () => {
  it('every tab shows the sign-in screen and says why, and a reload does not restore it', async () => {
    const server = standIn();
    const channel = browser();
    const first = openTab(server, channel());
    const second = openTab(server, channel());
    await pass(LIMIT + 70);
    for (const tab of [first, second]) {
      expect(shown(tab.container)).toBe('sign-in');
      expect(saysWhy(tab.container)).toBe(true);
      expect(within(tab.container).queryByRole('dialog')).toBeNull();
    }
    expect(server.signals()).toBe(0);
    cleanup();
    const reloaded = openTab(server);
    await pass(5);
    expect(shown(reloaded.container)).toBe('sign-in');
  });

  it('also when the server cannot be reached', async () => {
    const server = standIn();
    await signedIn(server);
    server.offline = true;
    await pass(LIMIT + 75);
    expect(shown()).toBe('sign-in');
    expect(saysWhy()).toBe(true);
    // The server is what ends the session: once back, a reload finds it ended.
    server.offline = false;
    cleanup();
    openTab(server);
    await pass(5);
    expect(shown()).toBe('sign-in');
  });

  it.each([
    ['reachable', false],
    ['unreachable', true],
  ])('at once after the computer wakes past the limit (server %s)', async (_name, offline) => {
    const server = standIn();
    await signedIn(server);
    server.offline = offline;
    // Asleep: the wall clock moves on and the timers do not run.
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    fireEvent.focus(window);
    await pass(3);
    expect(shown()).toBe('sign-in');
    expect(saysWhy()).toBe(true);
    expect(server.signals()).toBe(0);
  });

  it('a key pressed after waking past the limit does not bring the session back', async () => {
    const server = standIn();
    await signedIn(server);
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    key();
    await pass(3);
    expect(shown()).toBe('sign-in');
    expect(server.live).toBe(false);
  });
});

describe('P1-38 a reload, a second tab and an exempt account', () => {
  it('a reload and a second tab inside the limit stay signed in, and are not activity', async () => {
    const server = standIn();
    await signedIn(server);
    await pass(LIMIT / 2);
    cleanup();
    const reloaded = openTab(server);
    const second = openTab(server);
    await pass(5);
    expect(shown(reloaded.container)).toBe('app');
    expect(shown(second.container)).toBe('app');
    expect(server.signals()).toBe(0);
  });

  it('an exempt account gets no warning, is not signed out, and still sends the signal', async () => {
    const server = standIn();
    server.applies = false;
    await signedIn(server);
    await pass(3 * LIMIT);
    expect(warning()).toBeNull();
    expect(shown()).toBe('app');
    key();
    await pass(1);
    expect(server.signals()).toBe(1);
  });
});
