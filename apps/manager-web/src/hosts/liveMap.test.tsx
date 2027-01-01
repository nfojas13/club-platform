// The live map screen against a stand-in server and socket, through the real api-client and store.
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
type Layout = components['schemas']['Layout'];

const { hosts: en } = resources.en;
const BRANCH = '0198f2a4-7c1e-7b3a-9d52-1f6a0c9e4c01';
const TOPIC = `branch:${BRANCH}:map`;

const seat = (number: number, more: Partial<LiveStation> = {}): LiveStation => ({
  stationId: `s${number}`,
  number,
  name: `Seat name ${number}`,
  status: 'idle',
  lockMode: 'follow_image',
  staffLocked: false,
  blocked: false,
  duplicate: false,
  version: 1,
  ...more,
});
const inUse = seat(2, {
  status: 'in_use',
  session: {
    id: 'x',
    customerKind: 'member',
    displayName: 'Bea',
    status: 'active',
    startedAt: '2027-01-01T04:55:00Z',
    version: 1,
  },
});

class FakeSocket implements SocketLike {
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  closed = false;
  topics: string[] = [];

  send(data: string): void {
    const message = JSON.parse(data) as { type: string; requestId?: string; topics?: string[] };
    queueMicrotask(() => {
      if (this.closed) return;
      if (message.type === 'authenticate') {
        this.emit('connection.authenticated', {
          sessionId: 's',
          expiresInSeconds: 900,
          heartbeatIntervalSeconds: 25,
        });
      }
      if (message.type === 'subscribe') {
        this.topics = message.topics ?? [];
        this.emit('subscription.updated', {
          requestId: message.requestId,
          topics: this.topics,
          refused: [],
        });
      }
    });
  }
  close(): void {
    this.closed = true;
  }
  emit(type: string, data: object, occurredAt = '2027-01-01T06:00:01Z'): void {
    this.onmessage?.({
      data: JSON.stringify({ id: 'e', type, v: 1, branchId: BRANCH, occurredAt, data }),
    });
  }
}

const ALL: readonly (typeof PERMISSION_KEYS)[number][] = PERMISSION_KEYS;

function open({ stations = [seat(1), inUse], layouts = [] as Layout[], permissions = ALL } = {}) {
  const server = { stations, calls: [] as string[], failing: new Map<string, number>() };
  const sockets: FakeSocket[] = [];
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
  const answer = (path: string): unknown => {
    if (path === '/auth/refresh') {
      return {
        accessToken: `h.${btoa(JSON.stringify({ sid: 's' }))}.s`,
        accessTokenExpiresAt: '2030-01-01T00:00:00Z',
      };
    }
    if (path === '/auth/me') return me;
    if (path.endsWith('/live-map')) {
      return { serverTime: '2027-01-01T06:00:00Z', stations: server.stations };
    }
    if (path.endsWith('/layouts')) return { items: layouts, page: {} };
    return {};
  };
  const fetch: FetchLike = (url, init) => {
    const [path = ''] = url.replace('/api/v1', '').split('?');
    server.calls.push(`${init.method} ${path}`);
    const status = server.failing.get(path.split('/').at(-1)!) ?? 200;
    return Promise.resolve({
      status,
      headers: { get: () => null },
      text: () =>
        Promise.resolve(
          JSON.stringify(status === 200 ? answer(path) : { status, code: 'forbidden' }),
        ),
    });
  };
  const auth = new AuthStore(
    createWebClient({ fetch, auth: { platform: 'web', lock: (work) => work() } }),
    {
      url: 'ws://localhost/ws/v1/manager',
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        queueMicrotask(() => socket.onopen?.({}));
        return socket;
      },
    },
  );
  void auth.start();
  const router = createMemoryRouter(routes, { initialEntries: ['/pcs/map'] });
  const view = render(<App router={router} auth={auth} />);
  const loads = () => server.calls.filter((call) => call.endsWith('/live-map')).length;
  return { server, auth, sockets, loads, view, user: userEvent.setup() };
}

const live = () => screen.findByText(en.map.live);
const seats = () =>
  within(screen.getByRole('list', { name: en.map.seats })).getAllByRole('listitem');

describe('live map', () => {
  it('shows a numbered grid with status in words, the user and the time used', async () => {
    const app = open({
      stations: [
        seat(1, { lockMode: 'lock_off', trialReleaseMinutes: 5, blocked: true, duplicate: true }),
        inUse,
      ],
    });
    await live();
    const [first, second] = seats();
    expect(first!.textContent).toContain(en.map.status.idle);
    expect(first!.textContent).toContain(en.lock_off);
    expect(first!.textContent).toContain('Trial release: 5 min');
    expect(first!.textContent).toContain(en.map.blocked);
    expect(first!.textContent).toContain(en.map.duplicate);
    expect(first!.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(second!.textContent).toContain(en.map.status.in_use);
    expect(second!.textContent).toContain('Bea');
    expect(second!.textContent).toContain('Time used: 1 h 5 min');
    expect(app.sockets[0]!.topics).toEqual([TOPIC]);
    const result = await axe.run(app.view.container, {
      rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
    });
    expect(result.violations).toEqual([]);
  });

  it('draws a floor plan and lists the seats that are not on it', async () => {
    const app = open({
      layouts: [
        {
          id: 'l1',
          branchId: BRANCH,
          name: 'Ground floor',
          version: 1,
          items: [{ stationId: 's2', x: 4, y: 3, rotation: 0 }],
        },
      ],
    });
    await live();
    const plan = screen.getByRole('region', { name: 'Floor plan: Ground floor' });
    const placed = within(plan).getByRole('listitem');
    expect(placed.textContent).toContain('Bea');
    expect(placed.style.gridColumnStart).toBe('1');
    expect(
      within(screen.getByRole('list', { name: en.map.unplaced })).getByText('Seat name 1'),
    ).toBeTruthy();
    await app.user.selectOptions(screen.getByLabelText(en.map.view), en.map.numbered);
    expect(seats()).toHaveLength(2);
  });

  it('follows events, says when it is out of date and loads again after reconnecting', async () => {
    const app = open();
    await live();
    const socket = app.sockets[0]!;
    act(() =>
      socket.emit('station.updated', {
        station: seat(1, { status: 'maintenance' }),
        removed: false,
      }),
    );
    expect(seats()[0]!.textContent).toContain(en.map.status.maintenance);

    const before = app.loads();
    app.server.stations = [seat(3)];
    act(() => socket.onclose?.({ code: 1013 }));
    expect(screen.getByText(en.map.stale)).toBeTruthy();
    // The seats stay on screen while it is out of date.
    expect(seats()).toHaveLength(2);
    act(() => void window.dispatchEvent(new Event('online')));
    await live();
    expect(app.loads()).toBeGreaterThan(before);
    expect(seats()).toHaveLength(1);
  });

  it('signs out at once when the session is revoked', async () => {
    const app = open();
    await live();
    act(() =>
      app.sockets[0]!.emit('operator_session.revoked', { sessionId: 's', reason: 'revoked' }),
    );
    await screen.findByText(resources.en.auth.sessionEnded);
    expect(screen.queryByText('Bea')).toBeNull();
    await waitFor(() => expect(app.sockets.at(-1)!.closed).toBe(true));
  });

  it('never reports socket traffic as activity', async () => {
    const app = open();
    await live();
    act(() => {
      for (let second = 2; second < 20; second += 1) {
        app.sockets[0]!.emit(
          'station.updated',
          { station: seat(1), removed: false },
          `2027-01-01T06:00:${String(second).padStart(2, '0')}Z`,
        );
      }
    });
    expect(app.server.calls.filter((call) => call === 'POST /auth/activity')).toEqual([]);
  });

  it('takes 200 seats and changes only the one of an event', async () => {
    const app = open({ stations: Array.from({ length: 200 }, (_, i) => seat(i + 1)) });
    await live();
    expect(seats()).toHaveLength(200);
    act(() =>
      app.sockets[0]!.emit('station.updated', {
        station: seat(200, { status: 'offline' }),
        removed: false,
      }),
    );
    expect(seats()[199]!.textContent).toContain(en.map.status.offline);
  });

  it('takes the seats away on a 403 of the map and asks who the operator is', async () => {
    const app = open();
    await live();
    const asked = () => app.server.calls.filter((call) => call === 'GET /auth/me').length;
    const before = asked();
    app.server.failing.set('live-map', 403);
    act(() => app.sockets[0]!.onclose?.({ code: 1013 }));
    act(() => void window.dispatchEvent(new Event('online')));
    await screen.findByText(resources.en.common.noPermission);
    expect(screen.queryByText('Bea')).toBeNull();
    expect(asked()).toBeGreaterThan(before);
  });

  it('says that the floor plans failed, keeps the seats and tries again', async () => {
    const layouts: Layout[] = [
      { id: 'l1', branchId: BRANCH, name: 'Ground floor', version: 1, items: [] },
    ];
    const app = open({ layouts });
    app.server.failing.set('layouts', 500);
    await screen.findByText(en.map.layoutsFailed);
    expect(seats()).toHaveLength(2);
    app.server.failing.clear();
    await app.user.click(screen.getByRole('button', { name: resources.en.common.retry }));
    await screen.findByLabelText(en.map.view);
    expect(screen.queryByText(en.map.layoutsFailed)).toBeNull();
  });

  it('asks for nothing without hosts.view', async () => {
    const app = open({ permissions: ['customers.view'] });
    await screen.findByText(resources.en.common.noPermission);
    expect(app.loads()).toBe(0);
    expect(app.sockets.flatMap((socket) => socket.topics)).toEqual([]);
  });
});
