// Seat actions from the live map, against a stand-in server through the real api-client and store.
import type { FetchLike, SocketLike } from '@club/api-client';
import { PERMISSION_KEYS, resources, type components } from '@club/ui-shared';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { createMemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { App } from '../app/App';
import { routes } from '../app/routes';
import { createWebClient } from '../auth/client';
import { AuthStore } from '../auth/store';

type LiveStation = components['schemas']['LiveStation'];
type Key = (typeof PERMISSION_KEYS)[number];

const en = resources.en.hosts.action;
const problems = resources.en.errors.problem;
const ALL: readonly Key[] = PERMISSION_KEYS;
const BRANCH = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c01';
const BASE = `/branches/${BRANCH}`;

const free: LiveStation = {
  stationId: 's1',
  number: 1,
  name: 'Front',
  status: 'idle',
  lockMode: 'follow_image',
  staffLocked: false,
  blocked: false,
  duplicate: false,
  clientVersion: '1.0.0',
  version: 4,
};
const taken: LiveStation = {
  ...free,
  status: 'in_use',
  session: {
    id: 'play1',
    customerKind: 'member',
    displayName: 'Bea',
    status: 'active',
    startedAt: '2027-01-01T04:55:00Z',
    version: 7,
  },
};

interface Sent {
  path: string;
  body: unknown;
  key: string | undefined;
}
type Answer = { status: number; body: unknown } | 'network';

/** Confirms the map's topic, so that the map is live, and announces changes of the seat. */
class FakeSocket implements SocketLike {
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  private count = 0;

  send(data: string): void {
    const message = JSON.parse(data) as { type: string; requestId?: string; topics?: string[] };
    queueMicrotask(() => {
      if (message.type === 'authenticate') {
        this.emit('connection.authenticated', {
          sessionId: 's',
          expiresInSeconds: 900,
          heartbeatIntervalSeconds: 25,
        });
      }
      if (message.type === 'subscribe') {
        this.emit('subscription.updated', {
          requestId: message.requestId,
          topics: message.topics,
          refused: [],
        });
      }
    });
  }
  close(): void {}
  emit(type: string, data: object): void {
    const occurredAt = `2027-01-01T06:00:${String((this.count += 1)).padStart(2, '0')}Z`;
    this.onmessage?.({
      data: JSON.stringify({ id: occurredAt, type, v: 1, branchId: BRANCH, occurredAt, data }),
    });
  }
}

function open({ station = free, permissions = ALL, guests = true } = {}) {
  const server = {
    sent: [] as Sent[],
    asked: [] as string[],
    /** Answers to POSTs, in order; then success. */
    answers: [] as Answer[],
    hold: undefined as Promise<void> | undefined,
  };
  const me = {
    id: 'ana',
    username: 'ana',
    displayName: 'Ana',
    mustChangePassword: false,
    sessionId: 's',
    organization: {
      name: 'Club',
      currency: 'PHP',
      timeZone: 'Asia/Manila',
      defaultLocale: 'en-PH',
    },
    branches: [{ id: BRANCH, code: 'MNL', name: 'Manila', status: 'active', version: 1 }],
    permissions: permissions.map((permission) => ({ permission, allBranches: true })),
  };
  const get = (path: string): unknown => {
    if (path === '/auth/refresh') {
      return {
        accessToken: `h.${btoa(JSON.stringify({ sid: 's' }))}.s`,
        accessTokenExpiresAt: '2030-01-01T00:00:00Z',
      };
    }
    if (path === '/auth/me') return me;
    if (path.endsWith('/live-map')) {
      return { serverTime: '2027-01-01T06:00:00Z', stations: [station] };
    }
    if (path.endsWith('/pc-settings')) return { guestSignInEnabled: guests };
    if (path === '/customers') {
      return { items: [{ id: 'm1', displayName: 'Carlo', username: 'carlo' }], page: {} };
    }
    return { items: [], page: {} };
  };
  const done = (path: string, body: unknown): unknown =>
    path.endsWith('/commands')
      ? {
          commandId: 'c',
          type: (body as { type: string }).type,
          status: ['lock', 'unlock'].includes((body as { type: string }).type) ? 'applied' : 'sent',
        }
      : {};
  const fetch: FetchLike = async (url, init) => {
    const [path = ''] = url.replace('/api/v1', '').split('?');
    const posted = init.method === 'POST' && path.startsWith(BASE);
    let answer: Answer;
    if (posted) {
      const body: unknown = JSON.parse(init.body!);
      server.sent.push({
        path: path.slice(BASE.length),
        body,
        key: init.headers['Idempotency-Key'],
      });
      await server.hold;
      answer = server.answers.shift() ?? { status: 200, body: done(path, body) };
    } else {
      server.asked.push(url);
      answer = { status: 200, body: get(path) };
    }
    if (answer === 'network') throw new TypeError('offline');
    const { status, body } = answer;
    return {
      status,
      headers: { get: () => null },
      text: () => Promise.resolve(JSON.stringify(body)),
    };
  };
  let socket: FakeSocket | undefined;
  const auth = new AuthStore(
    createWebClient({ fetch, auth: { platform: 'web', lock: (work) => work() } }),
    {
      url: 'ws://localhost/ws/v1/manager',
      createSocket: () => {
        const created = (socket = new FakeSocket());
        queueMicrotask(() => created.onopen?.({}));
        return created;
      },
    },
  );
  void auth.start();
  const router = createMemoryRouter(routes, { initialEntries: ['/pcs/map'] });
  const view = render(<App router={router} auth={auth} />);
  const change = (next: LiveStation) =>
    act(() => socket!.emit('station.updated', { station: next, removed: false }));
  const disconnect = () => act(() => socket!.onclose?.({ code: 1013 }));
  return { server, view, change, disconnect, user: userEvent.setup() };
}

const refused = (code: string, more: object = {}): Answer => ({
  status: code === 'validation_failed' ? 400 : 409,
  body: { status: 409, code, ...more },
});

async function seat(app: ReturnType<typeof open>) {
  await screen.findByText(
    resources[(localStorage.getItem('club.language') ?? 'en') as 'en'].hosts.map.live,
  );
  await app.user.click(await screen.findByRole('button', { name: /Front/ }));
  return screen.getByRole('dialog');
}
const button = (name: string) => screen.getByRole('button', { name });
const offered = (dialog: HTMLElement) =>
  within(within(dialog).getByRole('group', { name: en.actionsFor }))
    .getAllByRole('button')
    .map((item) => item.textContent);

describe('seat actions', () => {
  it('opens from the keyboard and offers what fits the seat', async () => {
    const app = open();
    const tile = await screen.findByRole('button', { name: /Front/ });
    tile.focus();
    await app.user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', { name: 'Seat 1: Front' });
    await waitFor(() =>
      expect(offered(dialog)).toEqual([
        en.signIn,
        en.lock,
        en.message,
        en.restart,
        en.shutdown,
        en.wake,
        en.maintenanceOn,
      ]),
    );
    const result = await axe.run(dialog, {
      rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
    });
    expect(result.violations).toEqual([]);
    await app.user.keyboard('{Escape}');
    await waitFor(() => expect(document.activeElement).toBe(tile));
  });

  it('rule-10 shows only what the operator may do', async () => {
    const app = open({ permissions: ['hosts.view', 'sessions.manage'] });
    const dialog = await seat(app);
    await waitFor(() => expect(offered(dialog)).toEqual([en.signIn]));
    await app.user.click(button(en.signIn));
    await screen.findByRole('button', { name: en.signInGuest });
    // Without customers.view only a guest can be signed in, and no member is asked for.
    expect(screen.queryByRole('search')).toBeNull();
    await app.user.click(button(en.signInGuest));
    await screen.findByText(en.signedIn);
    expect(app.server.sent).toMatchObject([
      { path: '/stations/s1/sessions', body: { kind: 'guest' } },
    ]);
    expect(app.server.asked.some((url) => url.includes('/customers'))).toBe(false);
  });

  it('makes no seat a button for an operator who may only look', async () => {
    open({ permissions: ['hosts.view', 'customers.view'] });
    await screen.findByText('Front');
    expect(screen.queryByRole('button', { name: /Front/ })).toBeNull();
  });

  it('signs in a member found by search, and no guest where guests are off', async () => {
    const app = open({ guests: false });
    await seat(app);
    await app.user.click(await screen.findByRole('button', { name: en.signIn }));
    await app.user.type(screen.getByLabelText(en.searchMembers), 'carlo{Enter}');
    await app.user.click(await screen.findByRole('button', { name: /Sign in Carlo/ }));
    await screen.findByText(en.signedIn);
    expect(screen.queryByRole('button', { name: en.signInGuest })).toBeNull();
    expect(app.server.asked.some((url) => url.includes('q=carlo'))).toBe(true);
    expect(app.server.sent[0]!.body).toEqual({ kind: 'member', customerId: 'm1' });
    expect(app.server.sent[0]!.key).toBeTruthy();
  });

  it('asks before signing out, restarting, shutting down and maintenance', async () => {
    const app = open({ station: taken });
    await seat(app);
    for (const [name, question] of [
      [en.signOut, 'Sign out Bea from this seat?'],
      [en.restart, 'Restart this PC? Bea will be signed out.'],
      [en.shutdown, 'Shut down this PC? Bea will be signed out.'],
      [en.maintenanceOn, en.confirm.maintenanceOn],
    ] as const) {
      await app.user.click(button(name));
      expect(screen.getByText(question)).toBeTruthy();
      await app.user.click(button(resources.en.common.cancel));
    }
    expect(app.server.sent).toEqual([]);

    await app.user.click(button(en.signOut));
    await app.user.click(button(en.signOut));
    await screen.findByText(en.signedOut);
    await app.user.click(button(en.maintenanceOn));
    await app.user.click(button(en.maintenanceOn));
    await screen.findByText(en.maintenanceStarted);
    expect(app.server.sent).toMatchObject([
      { path: '/sessions/play1/end', body: { version: 7 } },
      { path: '/stations/s1/service-state', body: { version: 4, serviceState: 'maintenance' } },
    ]);
  });

  it('sends once however often it is pressed, and repeats the key after no answer', async () => {
    const app = open();
    let release = () => {};
    app.server.hold = new Promise((resolve) => (release = resolve));
    // The api-client itself tries three times.
    app.server.answers.push('network', 'network', 'network');
    await seat(app);
    await app.user.click(button(en.restart));
    await app.user.dblClick(button(en.restart));
    await app.user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeTruthy();
    release();
    await screen.findByText(resources.en.operators.retrySafe, {}, { timeout: 5000 });
    expect(app.server.sent).toHaveLength(3);

    await app.user.click(button(en.restart));
    await screen.findByText(en.sent.restart);
    expect(new Set(app.server.sent.map((call) => call.key)).size).toBe(1);

    await app.user.click(button(en.restart));
    await app.user.click(button(en.restart));
    await waitFor(() => expect(app.server.sent).toHaveLength(5));
    expect(app.server.sent[4]!.key).not.toBe(app.server.sent[0]!.key);
  });

  it.each(['en', 'fil'] as const)('explains refusals and an expired command in %s', async (lng) => {
    localStorage.setItem('club.language', lng);
    const { hosts, errors } = resources[lng];
    const app = open();
    app.server.answers.push(refused('station_offline'), refused('station_in_use'), {
      status: 200,
      body: { commandId: 'c', type: 'shutdown', status: 'expired' },
    });
    await seat(app);
    await app.user.click(button(hosts.action.message));
    await app.user.type(screen.getByLabelText(hosts.action.messageText), 'Hi');
    await app.user.click(button(hosts.action.send));
    await screen.findByText(errors.problem.station_offline);
    await app.user.click(button(resources[lng].common.back));
    await app.user.click(button(hosts.action.maintenanceOn));
    await app.user.click(button(hosts.action.maintenanceOn));
    await screen.findByText(errors.problem.station_in_use);
    await app.user.click(button(resources[lng].common.cancel));
    await app.user.click(button(hosts.action.shutdown));
    await app.user.click(button(hosts.action.shutdown));
    const alert = await screen.findByText(hosts.action.expired.shutdown);
    expect(alert.closest('[role="alert"]')).not.toBeNull();
    localStorage.removeItem('club.language');
  });

  it('shows the field error of a message the server refuses, and keeps the text', async () => {
    const app = open();
    app.server.answers.push(
      refused('validation_failed', { errors: [{ pointer: '/message', code: 'invalid_value' }] }),
    );
    await seat(app);
    await app.user.click(button(en.message));
    await app.user.click(button(en.send));
    expect(screen.getByText(resources.en.errors.field.required)).toBeTruthy();
    const box = screen.getByLabelText<HTMLTextAreaElement>(en.messageText);
    await app.user.type(box, 'Hi\u200e');
    await app.user.click(button(en.send));
    await screen.findByText(en.messageCharacters);
    expect(screen.getByText(problems.validation_failed)).toBeTruthy();
    expect(box.value).toBe('Hi\u200e');
    expect(box.getAttribute('aria-invalid')).toBe('true');
  });

  it('words wake as sent only, and does not offer it without a PC', async () => {
    const app = open();
    await seat(app);
    await app.user.click(button(en.wake));
    await screen.findByText(en.sent.wake);
    app.view.unmount();
    const noPc: LiveStation = { ...free };
    delete noPc.clientVersion;
    const other = open({ station: noPc });
    await seat(other);
    expect(screen.queryByRole('button', { name: en.wake })).toBeNull();
  });

  const someoneElse: LiveStation = {
    ...taken,
    session: { ...taken.session!, id: 'play2', displayName: 'Carlo' },
  };
  const noAnswer = () => ['network', 'network', 'network'] as Answer[];
  const gaveUp = () => screen.findByText(resources.en.operators.retrySafe, {}, { timeout: 5000 });
  const keys = (app: ReturnType<typeof open>) => new Set(app.server.sent.map((call) => call.key));

  it('repeats a restart with its key for the same person, not for the next one', async () => {
    const app = open({ station: taken });
    app.server.answers.push(...noAnswer());
    await seat(app);
    await app.user.click(button(en.restart));
    await app.user.click(button(en.restart));
    await gaveUp();
    app.change(someoneElse);
    expect(button(en.restart).getAttribute('aria-disabled')).toBe('true');
    await app.user.click(button(resources.en.common.cancel));
    await app.user.click(button(en.restart));
    await app.user.click(button(en.restart));
    await screen.findByText(en.sent.restart);
    expect(keys(app).size).toBe(2);
  });

  it.each([
    ['another person', someoneElse],
    ['another lock state', { ...taken, version: 5 }],
  ])('locks with a new key for %s', async (_, next) => {
    const app = open({ station: taken });
    app.server.answers.push(...noAnswer());
    await seat(app);
    await app.user.click(button(en.lock));
    await gaveUp();
    app.change(next);
    await app.user.click(button(en.lock));
    await screen.findByText(en.applied.lock);
    expect(keys(app).size).toBe(2);
  });

  it('does not send a message written for one person to the next', async () => {
    const app = open({ station: taken });
    await seat(app);
    await app.user.click(button(en.message));
    await app.user.type(screen.getByLabelText(en.messageText), 'For Bea');
    app.change(someoneElse);
    expect(screen.getByText(en.changed)).toBeTruthy();
    await app.user.click(button(en.send));
    expect(app.server.sent).toEqual([]);
  });

  it('does not restart or shut down from a map that is out of date', async () => {
    const app = open({ station: taken });
    await seat(app);
    for (const name of [en.restart, en.shutdown]) {
      await app.user.click(button(name));
      app.disconnect();
      expect(
        within(screen.getByRole('dialog')).getByText(resources.en.hosts.map.stale),
      ).toBeTruthy();
      expect(button(name).getAttribute('aria-disabled')).toBe('true');
      await app.user.click(button(name));
      await app.user.click(button(resources.en.common.cancel));
    }
    expect(app.server.sent).toEqual([]);
  });
});
