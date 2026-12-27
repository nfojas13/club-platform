// Web idle sign-out (ADR 0021), with a stand-in server that follows the contract.
import type { ApiClient, FetchLike, IdleSignOut, SessionChannel } from '@club/api-client';
import { resources } from '@club/ui-shared';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../app/App';
import { routes } from '../app/routes';
import { createWebClient } from '../auth/client';
import { AuthStore } from '../auth/store';
import { createIdleController } from './controller';
import { watchInput } from './watchInput';

// The events of a test are never trusted, so this stands for "the browser made it".
const real = vi.hoisted(() => ({ input: true }));
vi.mock('./input', () => ({ isRealInput: () => real.input }));

const { auth: en } = resources.en;

/** Other tabs, delivered at once. */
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
  real.input = true;
  Tabs.open = [];
  vi.useFakeTimers();
  vi.stubGlobal('BroadcastChannel', Tabs);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // A test may give the browser a service worker; no other test may see it.
  Reflect.deleteProperty(navigator, 'serviceWorker');
});

const pass = (seconds: number) => act(() => vi.advanceTimersByTimeAsync(seconds * 1000));

const state = (remainingSeconds: number, applies = true): IdleSignOut => ({
  applies,
  timeoutSeconds: 1800,
  ...(applies ? { remainingSeconds } : {}),
});

/** The server's side of one session: what is left goes down with time, a signal restores it. */
function session(limit = 1860) {
  const server = {
    limit,
    applies: true,
    last: Date.now(),
    down: false,
    silent: false,
    calls: [] as string[],
    left: () => Math.floor(server.limit - (Date.now() - server.last) / 1000),
    request: (method: string): Promise<IdleSignOut> => {
      server.calls.push(method);
      if (server.silent) return new Promise(() => undefined);
      if (server.down) return Promise.reject(new Error('offline'));
      if (method === 'post') server.last = Date.now();
      return Promise.resolve(state(Math.max(0, server.left()), server.applies));
    },
    count: (method: string) => server.calls.filter((call) => call === method).length,
  };
  return server;
}

function controller(server: ReturnType<typeof session>) {
  const warnings: (number | undefined)[] = [];
  const expired = vi.fn();
  const idle = createIdleController({
    client: { request: (method: string) => server.request(method) } as unknown as ApiClient,
    sessionId: 's',
    onWarning: (seconds) => warnings.push(seconds),
    onExpired: expired,
  });
  idle.start();
  void idle.read();
  return { idle, expired, warning: () => warnings.at(-1) };
}

describe('the activity signal', () => {
  it('is sent on input at most once in 60 seconds', async () => {
    const server = session();
    const { idle } = controller(server);
    await idle.signal();
    for (let second = 0; second < 59; second += 1) {
      await pass(1);
      await idle.signal();
    }
    expect(server.count('post')).toBe(1);
    await pass(1);
    await idle.signal();
    expect(server.count('post')).toBe(2);
  });

  it('is not sent by time passing or by reading', async () => {
    const server = session();
    const { idle } = controller(server);
    await pass(600);
    await idle.read();
    expect(server.count('post')).toBe(0);
  });

  it('is tried again after a failure on later input, at most every 5 seconds', async () => {
    const server = session();
    const { idle } = controller(server);
    server.down = true;
    await idle.signal();
    await pass(4);
    await idle.signal();
    expect(server.count('post')).toBe(1);
    await pass(1);
    server.down = false;
    await idle.signal();
    expect(server.count('post')).toBe(2);
  });

  it('follows keyboard and pointer input, not focus, scroll or a resting pointer', () => {
    vi.stubGlobal('PointerEvent', MouseEvent);
    const onInput = vi.fn();
    const stop = watchInput(onInput);
    for (const name of ['focus', 'scroll', 'visibilitychange', 'online']) {
      window.dispatchEvent(new Event(name));
    }
    fireEvent.pointerMove(window, { screenX: 5, screenY: 5 });
    fireEvent.pointerMove(window, { screenX: 5, screenY: 5 });
    expect(onInput).not.toHaveBeenCalled();
    fireEvent.pointerMove(window, { screenX: 6, screenY: 5 });
    fireEvent.keyDown(window, { key: 'a' });
    // A key held down repeats without anybody doing anything.
    fireEvent.keyDown(window, { key: 'a', repeat: true });
    fireEvent.pointerDown(window);
    fireEvent.wheel(window);
    fireEvent.touchStart(window);
    expect(onInput).toHaveBeenCalledTimes(5);
    real.input = false;
    fireEvent.keyDown(window, { key: 'a' });
    expect(onInput).toHaveBeenCalledTimes(5);
    stop();
  });
});

describe('the countdown', () => {
  it('asks the server before it warns, and then counts down', async () => {
    const server = session();
    const view = controller(server);
    await pass(1799);
    expect(server.count('get')).toBe(1);
    expect(view.warning()).toBeUndefined();
    await pass(1);
    expect(server.count('get')).toBe(2);
    expect(view.warning()).toBe(60);
    await pass(10);
    expect(view.warning()).toBe(50);
  });

  it('gives no warning when another tab was used', async () => {
    const server = session();
    const view = controller(server);
    await pass(1700);
    server.last = Date.now();
    await pass(100);
    expect(view.warning()).toBeUndefined();
    expect(view.expired).not.toHaveBeenCalled();
  });

  it('is shared with the other tabs of the session', async () => {
    const server = session();
    const first = controller(server);
    await pass(100);
    const second = controller(server);
    await second.idle.signal();
    server.calls.length = 0;
    // The first tab's own reading ran out at 1860; the signal of the second moved it on.
    await pass(1750);
    expect(first.warning()).toBeUndefined();
    expect(server.calls).toEqual([]);
  });

  it('warns, and clears the screen at zero, when the server cannot be reached', async () => {
    const server = session();
    const view = controller(server);
    await pass(1);
    server.down = true;
    await pass(1800);
    expect(view.warning()).toBeGreaterThan(0);
    await pass(60);
    expect(view.expired).toHaveBeenCalled();
    expect(view.idle.due()).toBe(true);
  });

  it('does not wait for a server that does not answer', async () => {
    const server = session();
    const view = controller(server);
    await pass(1);
    server.silent = true;
    await pass(1870);
    expect(view.expired).toHaveBeenCalled();
  });

  it('acts at once after sleep, by the wall clock', async () => {
    const server = session();
    const view = controller(server);
    await pass(1);
    server.down = true;
    vi.setSystemTime(Date.now() + 3_600_000);
    await pass(3);
    expect(view.expired).toHaveBeenCalled();
  });

  it('does nothing for an exempt account, which still signals', async () => {
    const server = session();
    server.applies = false;
    const view = controller(server);
    await pass(5000);
    await view.idle.signal();
    expect(view.warning()).toBeUndefined();
    expect(view.expired).not.toHaveBeenCalled();
    expect(server.calls).toEqual(['get', 'post']);
  });
});

describe('tabs with answers that cross', () => {
  it('applies and shares the answer of a signal although another tab spoke meanwhile', async () => {
    const server = session();
    const first = controller(server);
    await pass(1801);
    const second = controller(server);
    await pass(0);
    // The signal reaches the server late, so the other tab still reads the old time.
    const plain = server.request;
    let arrive = () => {};
    server.request = (method) => {
      if (method !== 'post') return plain(method);
      return new Promise((resolve) => {
        arrive = () => void plain(method).then(resolve);
      });
    };
    void first.idle.signal(true);
    await second.idle.read();
    arrive();
    await pass(1);
    expect(first.warning()).toBeUndefined();
    expect(second.warning()).toBeUndefined();
  });

  it('asks the server rather than believe a much shorter time from another tab', async () => {
    const server = session();
    const view = controller(server);
    await pass(100);
    await view.idle.signal();
    server.calls.length = 0;
    // What a tab says whose reading was answered before that signal.
    new Tabs('club-idle').postMessage({ sessionId: 's', applies: true, remainingMs: 30_000 });
    await pass(2);
    expect(view.warning()).toBeUndefined();
    expect(server.calls).toEqual(['get']);
  });

  it('takes a shorter time from another tab once the server confirms it', async () => {
    const server = session();
    const first = controller(server);
    const second = controller(server);
    await pass(1);
    server.limit = 300;
    server.calls.length = 0;
    await second.idle.read();
    await pass(241);
    expect(first.warning()).toBeGreaterThan(0);
    // No to and fro between the tabs.
    expect(server.count('get')).toBeLessThanOrEqual(4);
  });
});

// ---------------------------------------------------------------- the whole app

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

function appServer() {
  const server = session();
  const app = {
    session: server,
    sessionLive: true,
    offline: false,
    keys: [] as string[],
    fetch: (async (url, init) => {
      const key = `${init.method} ${url.replace('/api/v1', '')}`;
      app.keys.push(key);
      if (app.offline) throw new TypeError('offline');
      if (server.left() < 0) app.sessionLive = false;
      const answer = async (): Promise<[number, unknown]> => {
        if (!app.sessionLive) {
          return key === 'POST /auth/refresh'
            ? [401, { code: 'refresh_token_invalid', status: 401 }]
            : [401, { code: 'unauthenticated', status: 401 }];
        }
        if (key === 'POST /auth/refresh') {
          const accessToken = `h.${btoa(JSON.stringify({ sid: 's' }))}.s`;
          return [200, { accessToken, accessTokenExpiresAt: '2030-01-01T00:00:00Z' }];
        }
        if (key === 'GET /auth/me') return [200, operator];
        const method = init.method.toLowerCase();
        return [200, await server.request(method)];
      };
      const [status, body] = await answer();
      return {
        status,
        headers: { get: () => null },
        text: () => Promise.resolve(JSON.stringify(body)),
      };
    }) satisfies FetchLike,
  };
  return app;
}

function openTab(server: ReturnType<typeof appServer>, channel?: SessionChannel) {
  const store = new AuthStore(
    createWebClient({
      fetch: server.fetch,
      auth: { platform: 'web', lock: (work) => work(), ...(channel ? { channel } : {}) },
    }),
  );
  void store.start();
  const router = createMemoryRouter(routes);
  return render(<App router={router} auth={store} />);
}

const dialog = () => screen.queryByRole('dialog', { name: en.stillThereTitle });
const signInShown = () => screen.queryByRole('button', { name: en.signIn }) !== null;
const alerts = () =>
  screen
    .getAllByRole('alert')
    .map((alert) => alert.textContent)
    .filter(Boolean)
    .join(' ');

describe('the signed-in app', () => {
  it('warns with a minute left, and a key or the button keeps the session', async () => {
    const server = appServer();
    openTab(server);
    await pass(1801);
    expect(dialog()?.textContent).toContain(en.stillThereBody.replace('{{seconds}}', '59'));
    fireEvent.click(screen.getByRole('button', { name: en.stillThereStay }));
    await pass(1);
    expect(dialog()).toBeNull();
    expect(server.session.count('post')).toBe(1);
    await pass(1800);
    expect(dialog()).not.toBeNull();
    fireEvent.keyDown(document.body, { key: 'a' });
    await pass(1);
    expect(dialog()).toBeNull();
    expect(server.session.count('post')).toBe(2);
  });

  it('shows the sign-in screen at zero and says why', async () => {
    const server = appServer();
    openTab(server);
    await pass(1900);
    expect(signInShown()).toBe(true);
    expect(alerts()).toContain(en.idleSignedOut);
    expect(server.session.count('post')).toBe(0);
  });

  it('offers a new version to a tab that was signed out, and offering it is not activity', async () => {
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        ready: Promise.resolve(
          Object.assign(new EventTarget(), { waiting: {}, update: () => Promise.resolve() }),
        ),
      },
    });
    const server = appServer();
    openTab(server);
    await pass(1900);
    expect(signInShown()).toBe(true);
    expect(screen.getByText(resources.en.shell.updateReady)).toBeTruthy();
    expect(server.session.count('post')).toBe(0);
  });

  it('does so without the server too', async () => {
    const server = appServer();
    openTab(server);
    await pass(1);
    server.offline = true;
    await pass(1900);
    expect(signInShown()).toBe(true);
    expect(alerts()).toContain(en.idleSignedOut);
  });

  it('tells every tab why', async () => {
    const listeners: ((message: unknown) => void)[] = [];
    const channel = (): SessionChannel => {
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
    const server = appServer();
    openTab(server, channel());
    openTab(server, channel());
    await pass(1900);
    const alerts = screen.getAllByRole('alert').filter((alert) => alert.textContent !== '');
    expect(alerts.map((alert) => alert.textContent)).toEqual([
      expect.stringContaining(en.idleSignedOut),
      expect.stringContaining(en.idleSignedOut),
    ]);
  });

  it('calls it an ended session when the server ends it long before the time', async () => {
    const server = appServer();
    openTab(server);
    await pass(1);
    server.sessionLive = false;
    await pass(61);
    expect(alerts()).toContain(en.sessionEnded);
  });

  it('asks again on focus, and only then', async () => {
    const server = appServer();
    openTab(server);
    await pass(1);
    server.keys.length = 0;
    fireEvent.focus(window);
    await pass(1);
    expect(server.keys).toContain('GET /auth/activity');
    expect(server.keys).not.toContain('POST /auth/activity');
  });
});
