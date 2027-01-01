/**
 * P2-25 acceptance tests: the live map, written from the task's criteria, ADR 0019, ADR 0021 and the
 * contract. The real App, AuthStore and api-client run; only HTTP and the socket are stand-ins.
 */
import type { FetchLike, LiveMap, LiveStation, RealtimeOptions } from '@club/api-client';
import { PERMISSION_KEYS, resources, type components } from '@club/ui-shared';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app/App';
import { routes } from '../src/app/routes';
import { createWebClient } from '../src/auth/client';
import { AuthStore } from '../src/auth/store';

vi.mock('../src/idle/input', () => ({ isRealInput: () => true }));

type Layout = components['schemas']['Layout'];
type Status = LiveStation['status'];
type Socket = ReturnType<NonNullable<RealtimeOptions['createSocket']>>;

const { hosts, shell, auth: authText } = resources.en;
const en = hosts.map;

const T0 = Date.parse('2027-01-01T08:00:00.000Z');
const iso = (offsetSeconds: number) => new Date(T0 + offsetSeconds * 1000).toISOString();
const IDLE_LIMIT = 1800;

const seat = (number: number, change: Partial<LiveStation> = {}): LiveStation => ({
  stationId: `s${number}`,
  number,
  name: `PC-${String(number).padStart(2, '0')}`,
  status: 'idle',
  lockMode: 'follow_image',
  staffLocked: false,
  blocked: false,
  duplicate: false,
  version: 1,
  ...change,
});

const playing = (number: number, name: string, startedSecondsAgo: number, version = 1) =>
  seat(number, {
    status: 'in_use',
    session: {
      id: `ses${number}`,
      customerKind: 'member',
      displayName: name,
      status: 'active',
      startedAt: iso(-startedSecondsAgo),
      version,
    },
  });

const ALL_VIEW = [{ permission: 'hosts.view', allBranches: true }];

function standIn() {
  const server = {
    permissions: ALL_VIEW as unknown[],
    seats: { mnl: [seat(1), seat(2)], ceb: [seat(7, { name: 'CEB-07' })] } as Record<
      string,
      LiveStation[]
    >,
    layouts: {} as Record<string, Layout[]>,
    /** What the database clock says, in seconds after T0. */
    at: 0,
    live: true,
    mapFails: false,
    /** While true, live-map answers wait for `answer()`; each was read when it was asked for. */
    holdMap: false,
    held: [] as (() => void)[],
    /** While true, sockets never open. */
    down: false,
    silent: false,
    holdSubscribe: false,
    heldSubscribes: [] as (() => void)[],
    refuse: false,
    idle: false,
    lastActivity: Date.now(),
    log: [] as string[],
    sockets: [] as FakeSocket[],
    answer(): void {
      server.held.splice(0).forEach((release) => release());
    },
    count: (entry: string): number => server.log.filter((line) => line === entry).length,
    mapReads: (branch = 'mnl'): number => server.count(`GET /branches/${branch}/live-map`),
    socket: (): FakeSocket => server.sockets.at(-1)!,
    openSockets: (): FakeSocket[] => server.sockets.filter((s) => !s.closed),
    topics: (): string[] => server.socket().topics,
    emit(type: string, data: unknown, occurredSeconds: number, branchId = 'mnl'): void {
      server.socket().deliver({
        id: `e${server.log.length}-${occurredSeconds}`,
        type,
        v: 1,
        branchId,
        occurredAt: iso(occurredSeconds),
        data,
      });
    },
    seatEvent(
      station: LiveStation,
      occurredSeconds: number,
      removed = false,
      branch = 'mnl',
    ): void {
      server.emit('station.updated', { station, removed }, occurredSeconds, branch);
    },
    createSocket: (): Socket => {
      const socket = new FakeSocket(server);
      server.sockets.push(socket);
      return socket;
    },
    fetch: (async (url: string, init: Parameters<FetchLike>[1]): ReturnType<FetchLike> => {
      await Promise.resolve();
      const path = url.replace('/api/v1', '').split('?')[0]!;
      const line = `${init.method} ${path}`;
      server.log.push(line);
      const answer = (status: number, body?: unknown) => ({
        status,
        headers: { get: () => null },
        text: () => Promise.resolve(body === undefined ? '' : JSON.stringify(body)),
      });
      // ADR 0021: the server ends a session that is past its idle limit.
      if (server.idle && Date.now() - server.lastActivity >= (IDLE_LIMIT + 60) * 1000) {
        server.live = false;
      }
      if (!server.live) {
        return answer(401, {
          status: 401,
          code: line === 'POST /auth/refresh' ? 'refresh_token_invalid' : 'unauthenticated',
        });
      }
      const page = (items: unknown[]) => answer(200, { items, page: {} });
      if (line === 'POST /auth/refresh') {
        return answer(200, {
          accessToken: `h.${btoa(JSON.stringify({ sid: 's' }))}.s`,
          accessTokenExpiresAt: '2099-01-01T00:00:00Z',
        });
      }
      if (line === 'GET /auth/me') {
        return answer(200, {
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
          branches: [
            { id: 'mnl', code: 'MNL', name: 'Manila', status: 'active', version: 1 },
            { id: 'ceb', code: 'CEB', name: 'Cebu', status: 'active', version: 1 },
          ],
          permissions: server.permissions,
        });
      }
      if (path === '/auth/activity') {
        if (init.method === 'POST') server.lastActivity = Date.now();
        const left = Math.floor(IDLE_LIMIT + 60 - (Date.now() - server.lastActivity) / 1000);
        return answer(200, {
          applies: server.idle,
          timeoutSeconds: IDLE_LIMIT,
          ...(server.idle ? { remainingSeconds: Math.max(0, left) } : {}),
        });
      }
      const match = /^\/branches\/(\w+)\/(live-map|layouts)$/.exec(path);
      if (match && init.method === 'GET') {
        const branch = match[1]!;
        if (match[2] === 'layouts') return page(server.layouts[branch] ?? []);
        if (server.mapFails) return answer(503, { status: 503, code: 'service_unavailable' });
        const read: LiveMap = {
          serverTime: iso(server.at),
          stations: structuredClone(server.seats[branch] ?? []),
        };
        if (server.holdMap) await new Promise<void>((release) => server.held.push(release));
        return answer(200, read);
      }
      return answer(404, { status: 404, code: 'not_found' });
    }) satisfies FetchLike,
  };
  return server;
}
type Server = ReturnType<typeof standIn>;

/** What a socket needs of the stand-in server. */
interface SocketHost {
  log: string[];
  down: boolean;
  silent: boolean;
  holdSubscribe: boolean;
  heldSubscribes: (() => void)[];
  refuse: boolean;
}

class FakeSocket implements Socket {
  onopen: Socket['onopen'] = null;
  onmessage: Socket['onmessage'] = null;
  onclose: Socket['onclose'] = null;
  onerror: Socket['onerror'] = null;
  closed = false;
  topics: string[] = [];

  constructor(private readonly server: SocketHost) {
    setTimeout(() => {
      if (this.closed) return;
      if (server.down) this.serverClose(1006);
      else this.onopen?.({});
    }, 1);
  }

  send(data: string) {
    const message = JSON.parse(data) as { type: string; requestId?: string; topics?: string[] };
    const { server } = this;
    server.log.push(
      message.type === 'subscribe' ? `subscribe ${message.topics!.join(',')}` : message.type,
    );
    if (server.silent) return;
    const reply = (type: string, body: unknown) =>
      setTimeout(
        () =>
          this.deliver({ id: 'p', type, v: 1, branchId: 'mnl', occurredAt: iso(0), data: body }),
        1,
      );
    if (message.type === 'authenticate') {
      reply('connection.authenticated', {
        sessionId: 's',
        expiresInSeconds: 900,
        heartbeatIntervalSeconds: 25,
      });
    } else if (message.type === 'heartbeat') {
      reply('connection.heartbeat', {});
    } else if (message.type === 'subscribe') {
      const confirm = () => {
        const refused = server.refuse
          ? message.topics!.map((topic) => ({ topic, reason: 'topic_unavailable' }))
          : [];
        this.topics = server.refuse ? [] : message.topics!;
        reply('subscription.updated', {
          requestId: message.requestId,
          topics: this.topics,
          refused,
        });
      };
      if (server.holdSubscribe) server.heldSubscribes.push(confirm);
      else confirm();
    }
  }

  deliver(event: unknown) {
    if (!this.closed) this.onmessage?.({ data: JSON.stringify(event) });
  }

  serverClose(code: number) {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.({ code });
  }

  close() {
    this.closed = true;
  }
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  vi.setSystemTime(T0);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
});

const pass = (seconds: number) => act(() => vi.advanceTimersByTimeAsync(seconds * 1000));
const push = (work: () => void) =>
  act(async () => {
    work();
    await vi.advanceTimersByTimeAsync(10);
  });

async function open(server: Server, path = '/pcs/map') {
  server.lastActivity = Date.now();
  const client = createWebClient({
    fetch: server.fetch,
    auth: { platform: 'web', lock: (work) => work() },
  });
  const store = new AuthStore(client, {
    url: 'ws://localhost/ws/v1/manager',
    createSocket: server.createSocket,
  });
  void store.start();
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<App router={router} auth={store} />);
  await pass(2);
  return { router, store };
}

/** The tile of one seat, or nothing. */
function tile(name: string): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('main li')].find((li) =>
    [...li.querySelectorAll('*')].some((node) => node.textContent === name),
  );
}
const text = (name: string) => tile(name)?.textContent ?? '';
const says = (words: string) => document.querySelector('main')?.textContent?.includes(words);
const used = (time: string) => en.used.replace('{{time}}', time);

/** The map says it is live, and nothing on it says otherwise. */
function expectLive() {
  expect(screen.queryByText(en.live)).not.toBeNull();
  for (const warning of [en.stale, en.connecting, en.refused, en.loadFailed]) {
    expect(screen.queryByText(warning)).toBeNull();
  }
}
const expectNotLive = (warning: string) => {
  expect(screen.queryByText(warning)).not.toBeNull();
  expect(screen.queryByText(en.live)).toBeNull();
};
const signedOut = () => screen.queryByRole('button', { name: authText.signIn }) !== null;

// ---------------------------------------------------------------- criterion 1

const STATUSES: Status[] = [
  'offline',
  'idle',
  'in_use',
  'locked',
  'connection_lost',
  'maintenance',
  'out_of_order',
];

describe('P2-25.1 layout or numbered grid, status, user and time used', () => {
  it('without a layout: a grid in seat-number order', async () => {
    const server = standIn();
    server.seats.mnl = [seat(3), seat(1), seat(2)];
    await open(server);
    const names = [...document.querySelectorAll('main li')].map(
      (li) => /PC-\d\d/.exec(li.textContent ?? '')?.[0],
    );
    expect(names.filter(Boolean)).toEqual(['PC-01', 'PC-02', 'PC-03']);
    expectLive();
  });

  it('every status is shown as text and an icon of its own, not by colour alone', async () => {
    const server = standIn();
    server.seats.mnl = STATUSES.map((status, i) => seat(i + 1, { status }));
    await open(server);
    const icons = new Set<string>();
    STATUSES.forEach((status, i) => {
      const found = tile(`PC-0${i + 1}`)!;
      expect(found.textContent).toContain(en.status[status]);
      const icon = found.querySelector('svg');
      expect(icon, status).not.toBeNull();
      expect(icon!.getAttribute('aria-hidden')).toBe('true');
      icons.add(icon!.innerHTML);
    });
    expect(icons.size).toBe(STATUSES.length);
  });

  it('shows the user, marks a guest, and counts the time used from server times', async () => {
    const server = standIn();
    const guest = playing(2, 'Guest 7', 90);
    guest.session!.customerKind = 'guest';
    server.seats.mnl = [playing(1, 'Maria Santos', 65 * 60 + 5), guest, seat(3)];
    await open(server);
    expect(text('PC-01')).toContain('Maria Santos');
    expect(text('PC-01')).toContain(used('1 h 5 min'));
    expect(text('PC-02')).toContain(en.guest.replace('{{name}}', 'Guest 7'));
    expect(text('PC-02')).toContain(used('1 min'));
    expect(text('PC-03')).not.toContain(used('').trim());
    await pass(180);
    expect(text('PC-01')).toContain(used('1 h 8 min'));
  });

  it.each([
    ['years behind', Date.parse('2001-03-04T00:00:00Z')],
    ['years ahead', Date.parse('2044-01-01T00:00:00Z')],
    ['a day ahead', T0 + 86_400_000],
  ])('rule-01 a browser clock %s does not change the time used', async (_name, wrong) => {
    vi.setSystemTime(wrong);
    const server = standIn();
    server.seats.mnl = [playing(1, 'Maria', 600)];
    await open(server);
    expect(text('PC-01')).toContain(used('10 min'));
    await pass(120);
    expect(text('PC-01')).toContain(used('12 min'));
    // The clock is corrected, or DST moves it, while the map is open.
    vi.setSystemTime(wrong - 3_600_000 * 5);
    await pass(60);
    expect(text('PC-01')).toContain(used('13 min'));
  });

  it('a floor plan puts the seats in their cells, and lists those not on it', async () => {
    const server = standIn();
    server.seats.mnl = [seat(1), seat(2), seat(3)];
    server.layouts.mnl = [
      {
        id: 'f1',
        branchId: 'mnl',
        name: 'Floor 1',
        version: 1,
        items: [
          { stationId: 's2', x: 0, y: 0, rotation: 0 },
          { stationId: 's1', x: 3, y: 2, rotation: 0 },
          // A seat that has since been retired.
          { stationId: 'gone', x: 1, y: 1, rotation: 0 },
        ],
      },
    ];
    await open(server);
    const plan = screen.getByRole('region', { name: en.floor.replace('{{name}}', 'Floor 1') });
    expect(plan.contains(tile('PC-01')!)).toBe(true);
    expect(plan.contains(tile('PC-02')!)).toBe(true);
    expect(plan.contains(tile('PC-03')!)).toBe(false);
    expect([tile('PC-02')!.style.gridColumnStart, tile('PC-02')!.style.gridRowStart]).toEqual([
      '1',
      '1',
    ]);
    expect([tile('PC-01')!.style.gridColumnStart, tile('PC-01')!.style.gridRowStart]).toEqual([
      '4',
      '3',
    ]);
    expect(says(en.unplaced)).toBe(true);
    await push(() => fireEvent.change(screen.getByLabelText(en.view), { target: { value: '' } }));
    expect(screen.queryByRole('region', { name: /Floor 1/ })).toBeNull();
    expect(tile('PC-03')).toBeDefined();
  });

  it('shows that a lock is off or releases itself, and other warnings of a seat', async () => {
    const server = standIn();
    server.seats.mnl = [
      seat(1, { lockMode: 'lock_off' }),
      seat(2, { trialReleaseMinutes: 10 }),
      seat(3, { blocked: true, duplicate: true, staffLocked: true, status: 'offline' }),
    ];
    await open(server);
    expect(text('PC-01')).toContain(hosts.lock_off);
    expect(text('PC-02')).toContain(hosts.trialOn.replace('{{minutes}}', '10'));
    for (const words of [en.blocked, en.duplicate, en.staffLocked]) {
      expect(text('PC-03')).toContain(words);
    }
  });
});

// ---------------------------------------------------------------- criterion 2

describe('P2-25.2 updates over the live connection', () => {
  it('subscribes to the map topic of the branch, and loads after the confirmation', async () => {
    const server = standIn();
    server.holdSubscribe = true;
    await open(server);
    expect(server.count('subscribe branch:mnl:map')).toBe(1);
    expect(screen.queryByText(en.live)).toBeNull();
    // Changed before the subscription was in force: no event will tell of it.
    server.seats.mnl = [seat(1, { status: 'maintenance' }), seat(2)];
    server.at = 5;
    await push(() => server.heldSubscribes.splice(0).forEach((confirm) => confirm()));
    expect(text('PC-01')).toContain(en.status.maintenance);
    expectLive();
  });

  it('applies station.updated, adds a new seat and removes a removed one', async () => {
    const server = standIn();
    await open(server);
    const reads = server.mapReads();
    await push(() => server.seatEvent(playing(1, 'Jose', 0), 1));
    await push(() => server.seatEvent(seat(3), 1));
    await push(() => server.seatEvent(seat(2), 2, true));
    expect(text('PC-01')).toContain('Jose');
    expect(text('PC-01')).toContain(en.status.in_use);
    expect(tile('PC-03')).toBeDefined();
    expect(tile('PC-02')).toBeUndefined();
    // Events carry the state; nothing is fetched again.
    expect(server.mapReads()).toBe(reads);
  });

  it('ignores a station.updated not later than the map or the last change of that seat', async () => {
    const server = standIn();
    server.at = 100;
    await open(server);
    await push(() => server.seatEvent(seat(1, { status: 'maintenance' }), 99));
    await push(() => server.seatEvent(seat(1, { status: 'out_of_order' }), 100));
    expect(text('PC-01')).toContain(en.status.idle);
    await push(() => server.seatEvent(seat(1, { status: 'locked' }), 110));
    await push(() => server.seatEvent(seat(1, { status: 'offline', version: 9 }), 105));
    expect(text('PC-01')).toContain(en.status.locked);
    // Another seat keeps its own order.
    await push(() => server.seatEvent(seat(2, { status: 'offline' }), 105));
    expect(text('PC-02')).toContain(en.status.offline);
    // A late update does not bring a removed seat back.
    await push(() => server.seatEvent(seat(2), 120, true));
    await push(() => server.seatEvent(seat(2), 115));
    expect(tile('PC-02')).toBeUndefined();
  });

  it('ignores session.updated with an older version', async () => {
    const server = standIn();
    server.seats.mnl = [playing(1, 'Newest Name', 600, 5)];
    await open(server);
    const data = {
      sessionId: 'ses1',
      stationId: 's1',
      startedAt: iso(-600),
      status: 'active',
      customerKind: 'member',
    };
    await push(() =>
      server.emit('session.updated', { ...data, displayName: 'Old Name', version: 4 }, 3),
    );
    expect(text('PC-01')).toContain('Newest Name');
    await push(() =>
      server.emit('session.updated', { ...data, displayName: 'Renamed', version: 6 }, 4),
    );
    expect(text('PC-01')).toContain('Renamed');
  });

  it('events that arrive while the first load is on its way are applied to it if later', async () => {
    const server = standIn();
    server.holdMap = true;
    server.at = 100;
    server.seats.mnl = [seat(1), seat(2), seat(3), seat(4)];
    await open(server);
    await push(() => server.seatEvent(seat(1, { status: 'maintenance' }), 99));
    await push(() => server.seatEvent(playing(2, 'Late Comer', -101), 101));
    await push(() => server.seatEvent(seat(3, { status: 'offline' }), 104));
    await push(() => server.seatEvent(seat(3, { status: 'locked' }), 102));
    await push(() => server.seatEvent(seat(4), 103, true));
    await push(() => server.answer());
    expect(text('PC-01')).toContain(en.status.idle);
    expect(text('PC-02')).toContain('Late Comer');
    expect(text('PC-03')).toContain(en.status.offline);
    expect(tile('PC-04')).toBeUndefined();
    expectLive();
  });

  it('events that arrive while a reload is on its way are not lost', async () => {
    const server = standIn();
    await open(server);
    await push(() => server.socket().serverClose(1013));
    server.holdMap = true;
    server.at = 100;
    await pass(3);
    expect(server.held.length).toBeGreaterThan(0);
    await push(() => server.seatEvent(seat(1, { status: 'maintenance' }), 101));
    await push(() => server.answer());
    expect(text('PC-01')).toContain(en.status.maintenance);
  });

  it('an answer to an earlier request never replaces a newer map', async () => {
    const server = standIn();
    server.holdMap = true;
    await open(server);
    const first = server.held.splice(0);
    server.at = 50;
    server.seats.mnl = [seat(1, { status: 'maintenance' })];
    server.holdMap = false;
    await push(() => server.socket().serverClose(1013));
    await pass(3);
    await push(() => first.forEach((release) => release()));
    expect(text('PC-01')).toContain(en.status.maintenance);
    expect(tile('PC-02')).toBeUndefined();
    expectLive();
  });

  it.each([1013, 1006, 1001])(
    'close code %i: says out of date, then reconnects and replaces the whole map',
    async (code) => {
      const server = standIn();
      server.at = 100;
      await open(server);
      await push(() => server.seatEvent(seat(1, { status: 'locked' }), 500));
      server.down = true;
      await push(() => server.socket().serverClose(code));
      expectNotLive(en.stale);
      expect(tile('PC-01')).toBeDefined();
      await pass(40);
      expectNotLive(en.stale);
      // The database clock went back; the new map is the truth all the same.
      server.at = 200;
      server.seats.mnl = [seat(1), seat(9)];
      server.down = false;
      const reads = server.mapReads();
      await pass(40);
      expect(server.mapReads()).toBeGreaterThan(reads);
      expect(server.topics()).toEqual(['branch:mnl:map']);
      expect(text('PC-01')).toContain(en.status.idle);
      expect(tile('PC-02')).toBeUndefined();
      expect(tile('PC-09')).toBeDefined();
      expectLive();
      await push(() => server.seatEvent(seat(9, { status: 'maintenance' }), 201));
      expect(text('PC-09')).toContain(en.status.maintenance);
    },
  );

  it('a connection that stops answering is shown as out of date', async () => {
    const server = standIn();
    await open(server);
    server.silent = true;
    await pass(25 + 11);
    expect(screen.queryByText(en.live)).toBeNull();
  });

  it('the browser going offline is shown at once', async () => {
    const server = standIn();
    await open(server);
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    await push(() => window.dispatchEvent(new Event('offline')));
    expectNotLive(en.stale);
    online.mockRestore();
  });

  it('a reload that fails after reconnecting stays out of date and is tried again', async () => {
    const server = standIn();
    await open(server);
    server.mapFails = true;
    await push(() => server.socket().serverClose(1013));
    await pass(3);
    expectNotLive(en.loadFailed);
    expect(tile('PC-01')).toBeDefined();
    server.mapFails = false;
    server.seats.mnl = [seat(1, { status: 'maintenance' })];
    await pass(60);
    expect(text('PC-01')).toContain(en.status.maintenance);
    expectLive();
  });

  it('leaving the map ends the subscription', async () => {
    const server = standIn();
    const { router } = await open(server);
    await act(() => router.navigate('/pcs'));
    await pass(3);
    expect(server.topics()).toEqual([]);
    const reads = server.mapReads();
    await push(() => server.socket().serverClose(1013));
    await pass(40);
    expect(server.mapReads()).toBe(reads);
  });

  it('a branch switch shows only the new branch, whatever still arrives for the old one', async () => {
    const server = standIn();
    await open(server);
    server.holdMap = true;
    await push(() =>
      fireEvent.change(screen.getByLabelText(shell.branchSwitcher), { target: { value: 'ceb' } }),
    );
    await pass(2);
    // Nothing of the old branch while the new one loads.
    expect(tile('PC-01')).toBeUndefined();
    await push(() => server.seatEvent(seat(5, { name: 'MNL-05' }), 10));
    server.holdMap = false;
    await push(() => server.answer());
    expect(tile('CEB-07')).toBeDefined();
    expect(tile('PC-01')).toBeUndefined();
    expect(tile('MNL-05')).toBeUndefined();
    expect(server.topics()).toEqual(['branch:ceb:map']);
    await push(() =>
      server.seatEvent(seat(7, { name: 'CEB-07', status: 'locked' }), 20, false, 'ceb'),
    );
    expect(text('CEB-07')).toContain(en.status.locked);
    expectLive();
  });

  it('a subscription ended by the server is shown; without the permission the map goes', async () => {
    const server = standIn();
    await open(server);
    server.permissions = [];
    server.refuse = true;
    await push(() =>
      server.emit(
        'subscription.updated',
        { topics: [], refused: [{ topic: 'branch:mnl:map', reason: 'topic_unavailable' }] },
        5,
      ),
    );
    await pass(3);
    expect(tile('PC-01')).toBeUndefined();
    expect(screen.getByText(shell.noPermissionTitle)).toBeTruthy();
  });

  it('a refused subscription never reads as live, also while it is asked for again', async () => {
    const server = standIn();
    server.refuse = true;
    await open(server);
    expectNotLive(en.refused);
    let live = false;
    const watch = () => {
      live ||= screen.queryByText(en.live) !== null;
    };
    // The next questions get no answer for a while, as on a slow connection.
    server.holdSubscribe = true;
    for (let second = 0; second < 20; second += 1) {
      await pass(1);
      watch();
    }
    expect(live).toBe(false);
  });

  it('a refused subscription that is later allowed loads the map again and is live', async () => {
    const server = standIn();
    server.refuse = true;
    await open(server);
    server.refuse = false;
    server.at = 100;
    server.seats.mnl = [seat(1, { status: 'maintenance' })];
    await pass(30);
    expect(text('PC-01')).toContain(en.status.maintenance);
    expectLive();
  });
});

// ---------------------------------------------------------------- permissions

describe('rule-10 the live map needs hosts.view in the branch', () => {
  it.each([
    ['no permission', []],
    [
      'every other permission',
      PERMISSION_KEYS.filter((key) => key !== 'hosts.view').map((permission) => ({
        permission,
        allBranches: true,
      })),
    ],
    [
      'hosts.view in another branch only',
      [{ permission: 'hosts.view', allBranches: false, branchIds: ['ceb'] }],
    ],
  ])('%s: nothing is shown, asked for or subscribed', async (_name, permissions) => {
    const server = standIn();
    server.permissions = permissions;
    await open(server);
    await pass(30);
    expect(screen.getByText(shell.noPermissionTitle)).toBeTruthy();
    expect(tile('PC-01')).toBeUndefined();
    expect(server.log.filter((line) => line.includes('/branches/mnl/'))).toEqual([]);
    expect(server.log.filter((line) => line.includes('branch:mnl:map'))).toEqual([]);
  });
});

// ---------------------------------------------------------------- criteria 3 and 4

describe('P2-25.3 a revoked operator session signs out at once', () => {
  async function gone(server: Server) {
    expect(signedOut()).toBe(true);
    expect(tile('PC-01')).toBeUndefined();
    expect(document.body.textContent).not.toContain('Maria');
    expect(server.openSockets()).toHaveLength(0);
    const requests = server.log.length;
    await pass(600);
    expect(server.log.slice(requests).filter((l) => l.includes('/branches/'))).toEqual([]);
    expect(server.openSockets()).toHaveLength(0);
  }

  it.each(['revoked_by_operator', 'password_reset', 'disabled', 'signed_out', 'something_new'])(
    'operator_session.revoked (%s) clears the screen without waiting for any check',
    async (reason) => {
      const server = standIn();
      server.seats.mnl = [playing(1, 'Maria', 60)];
      await open(server);
      server.live = false;
      await push(() => server.emit('operator_session.revoked', { sessionId: 's', reason }, 1));
      await gone(server);
    },
  );

  it('close 4401 with a refresh that is refused signs out', async () => {
    const server = standIn();
    server.seats.mnl = [playing(1, 'Maria', 60)];
    await open(server);
    server.live = false;
    await push(() => server.socket().serverClose(4401));
    await pass(3);
    await gone(server);
  });
});

describe('P2-25.4 the live connection is not user activity', () => {
  it('events, heartbeats, reconnects and reloads do not delay idle sign-out', async () => {
    const server = standIn();
    server.idle = true;
    server.seats.mnl = [playing(1, 'Maria', 60)];
    await open(server);
    let warned = false;
    for (let second = 0; second < IDLE_LIMIT + 90 && !signedOut(); second += 10) {
      await push(() => server.seatEvent(playing(1, 'Maria', 60), second + 1));
      if (second % 300 === 290) await push(() => server.socket().serverClose(1013));
      await pass(10);
      warned ||= screen.queryByRole('dialog', { name: authText.stillThereTitle }) !== null;
    }
    expect(server.count('POST /auth/activity')).toBe(0);
    expect(server.count('heartbeat')).toBeGreaterThan(10);
    expect(warned).toBe(true);
    expect(signedOut()).toBe(true);
    expect(screen.getByText(authText.idleSignedOut)).toBeTruthy();
    expect(server.openSockets()).toHaveLength(0);
  }, 60_000);
});

// ---------------------------------------------------------------- criterion 5

describe('P2-25.5 200 stations', () => {
  it('shows all of them and keeps up with a burst that changes every one', async () => {
    const server = standIn();
    const many = Array.from({ length: 200 }, (_, i) => playing(i + 1, `Member ${i + 1}`, 60));
    server.seats.mnl = many;
    await open(server);
    const tiles = () => document.querySelectorAll('main ul[aria-label] > li').length;
    expect(tiles()).toBe(200);
    await push(() =>
      many.forEach((station, i) =>
        server.seatEvent({ ...station, status: 'connection_lost' }, 1 + i / 1000),
      ),
    );
    expect(tiles()).toBe(200);
    expect(
      [...document.querySelectorAll('main ul[aria-label] > li')].filter((li) =>
        li.textContent?.includes(en.status.connection_lost),
      ),
    ).toHaveLength(200);
  }, 60_000);
});
