/**
 * P2-26 acceptance tests: seat actions, written from the task's criteria in docs/PLAN.md, spec rules
 * 10 and 11, the contract and ADR 0027, not from the builder's code. The real App, AuthStore and
 * api-client run; only HTTP and the socket are stand-ins.
 */
import type { FetchLike, LiveStation, RealtimeOptions } from '@club/api-client';
import { resources } from '@club/ui-shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app/App';
import { routes } from '../src/app/routes';
import { createWebClient } from '../src/auth/client';
import { AuthStore } from '../src/auth/store';

vi.mock('../src/idle/input', () => ({ isRealInput: () => true }));

type Socket = ReturnType<NonNullable<RealtimeOptions['createSocket']>>;
type Language = 'en' | 'fil';
type Code = keyof typeof resources.en.errors.problem;

const en = resources.en.hosts.action;
const LANGUAGES: Language[] = ['en', 'fil'];
const AT = '2027-01-01T08:00:00.000Z';
const SOME_KEY = expect.any(String) as string;

const fill = (text: string, name: string) => text.replace('{{name}}', name);

// ---------------------------------------------------------------- seats

const seat = (number: number, change: Partial<LiveStation> = {}): LiveStation => ({
  stationId: `s${number}`,
  number,
  name: `PC-0${number}`,
  status: 'idle',
  lockMode: 'follow_image',
  staffLocked: false,
  blocked: false,
  duplicate: false,
  version: 3,
  clientVersion: '1.0.0',
  ...change,
});

const session = (id: string, name: string, version = 5) => ({
  id,
  customerKind: 'member' as const,
  displayName: name,
  status: 'active' as const,
  startedAt: AT,
  version,
});

const FREE = 'PC-01';
const TAKEN = 'PC-02';
const SEATS = () => [
  seat(1),
  seat(2, { status: 'in_use', session: session('ses-ana', 'Ana Cruz') }),
  seat(3, { status: 'locked', staffLocked: true }),
  seat(4, { status: 'maintenance' }),
];

// ---------------------------------------------------------------- stand-in server

interface Grant {
  permission: string;
  allBranches: boolean;
  branchIds?: string[];
}
const everywhere = (...names: string[]): Grant[] =>
  names.map((permission) => ({ permission, allBranches: true }));
const only = (branch: string, ...names: string[]): Grant[] =>
  names.map((permission) => ({ permission, allBranches: false, branchIds: [branch] }));
const ALL = everywhere('hosts.view', 'hosts.control', 'sessions.manage', 'customers.view');

interface Sent {
  path: string;
  body: Record<string, unknown>;
  key: string | undefined;
}

type Reply = { status: number; body: unknown };

function standIn(options: { grants?: Grant[]; guests?: boolean } = {}) {
  const server = {
    permissions: options.grants ?? ALL,
    guests: options.guests ?? true,
    seats: { mnl: SEATS(), ceb: [seat(7, { name: 'CEB-07' })] } as Record<string, LiveStation[]>,
    members: [
      { id: 'm1', username: 'bea', displayName: 'Bea Santos' },
      { id: 'm2', username: 'carlo', displayName: 'Carlo Reyes' },
    ],
    /** Every POST of a seat action, in order. */
    sent: [] as Sent[],
    gets: [] as string[],
    /** Answers to the next actions; without one the action succeeds. */
    replies: [] as Reply[],
    /** While true, no action is answered at all. */
    down: false,
    hold: false,
    held: [] as (() => void)[],
    socket: undefined as FakeSocket | undefined,
    release() {
      server.held.splice(0).forEach((go) => go());
    },
    /** What the server announces about a seat of the branch. */
    async change(station: LiveStation, removed = false) {
      const list = server.seats.mnl!;
      const at = list.findIndex((s) => s.stationId === station.stationId);
      if (removed) list.splice(at, 1);
      else list[at] = station;
      await act(async () => {
        server.socket!.deliver('station.updated', { station, removed });
        await new Promise((r) => setTimeout(r, 20));
      });
    },
    refuse(code: string, status = 409) {
      server.replies.push({ status, body: { status, code, detail: 'SERVER-DETAIL' } });
    },
    fetch: (async (url: string, init: Parameters<FetchLike>[1]): ReturnType<FetchLike> => {
      await Promise.resolve();
      const [path, query] = url.replace('/api/v1', '').split('?') as [string, string?];
      const answer = (status: number, body?: unknown) => ({
        status,
        headers: { get: () => null },
        text: () => Promise.resolve(body === undefined ? '' : JSON.stringify(body)),
      });
      if (path === '/auth/refresh') {
        return answer(200, {
          accessToken: `h.${btoa(JSON.stringify({ sid: 's' }))}.s`,
          accessTokenExpiresAt: '2099-01-01T00:00:00Z',
        });
      }
      if (path === '/auth/me') {
        return answer(200, {
          id: 'ops',
          username: 'ops',
          displayName: 'Op',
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
        return answer(200, { applies: false, timeoutSeconds: 1800 });
      }
      if (init.method === 'GET') {
        server.gets.push(url);
        const match = /^\/branches\/(\w+)\/(live-map|layouts|pc-settings)$/.exec(path);
        if (match?.[2] === 'live-map') {
          return answer(200, { serverTime: AT, stations: server.seats[match[1]!] });
        }
        if (match?.[2] === 'layouts') return answer(200, { items: [], page: {} });
        if (match?.[2] === 'pc-settings') {
          return answer(200, {
            branchId: match[1],
            guestSignInEnabled: server.guests,
            offlineTimeoutSeconds: 120,
            staffCodeSet: false,
            version: 1,
          });
        }
        if (path === '/customers') {
          const q = new URLSearchParams(query).get('q')?.toLowerCase() ?? '';
          const items = server.members
            .filter((m) => `${m.username} ${m.displayName}`.toLowerCase().includes(q))
            .map((m) => ({
              ...m,
              kind: 'member',
              status: 'active',
              mustChangePassword: false,
              homeBranchId: 'ceb',
              createdAt: AT,
              version: 1,
            }));
          return answer(200, { items, page: {} });
        }
        return answer(404, { status: 404, code: 'not_found' });
      }
      const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
      const headers = Object.fromEntries(
        Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
      );
      server.sent.push({ path, body, key: headers['idempotency-key'] });
      if (server.hold) await new Promise<void>((go) => server.held.push(go));
      if (server.down) throw new TypeError('Failed to fetch');
      const reply = server.replies.shift();
      if (reply) return answer(reply.status, reply.body);
      if (path.endsWith('/commands')) {
        const type = body.type as string;
        const applied = type === 'lock' || type === 'unlock';
        return answer(200, { commandId: 'c', type, status: applied ? 'applied' : 'sent' });
      }
      return answer(path.endsWith('/sessions') ? 201 : 200, { id: 'x', version: 2 });
    }) satisfies FetchLike,
  };
  return server;
}
type Server = ReturnType<typeof standIn>;

class FakeSocket implements Socket {
  onopen: Socket['onopen'] = null;
  onmessage: Socket['onmessage'] = null;
  onclose: Socket['onclose'] = null;
  onerror: Socket['onerror'] = null;
  private closed = false;
  private count = 0;

  constructor() {
    setTimeout(() => this.onopen?.({}), 1);
  }

  deliver(type: string, data: unknown) {
    if (this.closed) return;
    const id = `e${(this.count += 1)}`;
    this.onmessage?.({
      data: JSON.stringify({
        id,
        type,
        v: 1,
        branchId: 'mnl',
        occurredAt: new Date(Date.parse(AT) + this.count * 1000).toISOString(),
        data,
      }),
    });
  }

  send(raw: string) {
    const message = JSON.parse(raw) as { type: string; requestId?: string; topics?: string[] };
    setTimeout(() => {
      if (message.type === 'authenticate') {
        this.deliver('connection.authenticated', {
          sessionId: 's',
          expiresInSeconds: 900,
          heartbeatIntervalSeconds: 25,
        });
      } else if (message.type === 'subscribe') {
        this.deliver('subscription.updated', {
          requestId: message.requestId,
          topics: message.topics,
          refused: [],
        });
      } else this.deliver('connection.heartbeat', {});
    }, 1);
  }

  close() {
    this.closed = true;
  }
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

// ---------------------------------------------------------------- steps

const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 30)));

async function openMap(server: Server, language: Language = 'en') {
  localStorage.setItem('club.language', language);
  const client = createWebClient({
    fetch: server.fetch,
    auth: { platform: 'web', lock: (work) => work() },
  });
  const store = new AuthStore(client, {
    url: 'ws://localhost/ws/v1/manager',
    createSocket: () => (server.socket = new FakeSocket()),
  });
  void store.start();
  const router = createMemoryRouter(routes, { initialEntries: ['/pcs/map'] });
  render(<App router={router} auth={store} />);
  await screen.findByText(resources[language].hosts.map.live);
  await waitFor(() => expect(document.querySelectorAll('main li').length).toBeGreaterThan(0));
  return { store, router };
}

function tile(name: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>('main li')].find((li) =>
    li.textContent.includes(name),
  );
  if (!found) throw new Error(`No seat ${name}`);
  return found;
}
const seatButton = (name: string) => within(tile(name)).queryByRole('button');
const dialog = () => screen.getByRole('dialog');
const noDialog = () => expect(screen.queryByRole('dialog')).toBeNull();

async function openSeat(name: string) {
  fireEvent.click(seatButton(name)!);
  await settle();
  return dialog();
}

const button = (label: string) => within(dialog()).getByRole('button', { name: label });
const noButton = (label: string) =>
  expect(within(dialog()).queryByRole('button', { name: label }), label).toBeNull();

async function press(label: string) {
  fireEvent.click(button(label));
  await settle();
}

const says = (text: string) => dialog().textContent.includes(text);
const alerts = () =>
  within(dialog())
    .queryAllByRole('alert')
    .map((node) => node.textContent)
    .join(' ');

/** The accessible names of the dialog's buttons, without Close. */
const offered = () =>
  within(dialog())
    .queryAllByRole('button')
    .map((node) => node.textContent)
    .filter((name) => name !== resources.en.common.close)
    .sort();
const labels = (...keys: (keyof typeof en)[]) => keys.map((key) => en[key] as string).sort();

const COMMANDS = (station: string) => `/branches/mnl/stations/${station}/commands`;
const STATE = (station: string) => `/branches/mnl/stations/${station}/service-state`;
const START = '/branches/mnl/stations/s1/sessions';
const END = '/branches/mnl/sessions/ses-ana/end';

async function signInMember(name: string, language: Language = 'en') {
  await press(resources[language].hosts.action.signIn);
  const row = await within(dialog()).findByRole('button', { name: new RegExp(name) });
  fireEvent.click(row);
  await settle();
}

function typeMessage(text: string) {
  fireEvent.change(within(dialog()).getByRole('textbox', { name: en.messageText }), {
    target: { value: text },
  });
}

// ---------------------------------------------------------------- criterion 1

describe('P2-26.1 every seat action sends its request', () => {
  it('signs in a member found by searching, whatever their home branch', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    await press(en.signIn);
    const box = within(dialog()).getByRole('searchbox', { name: en.searchMembers });
    fireEvent.change(box, { target: { value: 'carlo' } });
    fireEvent.submit(box.closest('form')!);
    await settle();
    expect(within(dialog()).queryByRole('button', { name: /Bea Santos/ })).toBeNull();
    fireEvent.click(within(dialog()).getByRole('button', { name: /Carlo Reyes/ }));
    await settle();
    expect(server.sent).toEqual([
      { path: START, body: { kind: 'member', customerId: 'm2' }, key: SOME_KEY },
    ]);
    expect(says(en.signedIn)).toBe(true);
  });

  it('signs in a guest without a customer id', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    await press(en.signIn);
    await press(en.signInGuest);
    expect(server.sent).toEqual([{ path: START, body: { kind: 'guest' }, key: SOME_KEY }]);
    expect(says(en.signedIn)).toBe(true);
  });

  it('signs out the session of the seat, with its version', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(TAKEN);
    await press(en.signOut);
    await press(en.signOut);
    expect(server.sent).toEqual([{ path: END, body: { version: 5 }, key: SOME_KEY }]);
    expect(says(en.signedOut)).toBe(true);
  });

  it.each([
    ['lock', FREE, 's1', en.lock, en.applied.lock],
    ['unlock', 'PC-03', 's3', en.unlock, en.applied.unlock],
    ['wake', FREE, 's1', en.wake, en.sent.wake],
  ])('%s is sent at once', async (type, name, station, label, done) => {
    const server = standIn();
    await openMap(server);
    await openSeat(name);
    await press(label);
    expect(server.sent).toEqual([{ path: COMMANDS(station), body: { type }, key: SOME_KEY }]);
    expect(says(done)).toBe(true);
    expect(alerts()).toBe('');
  });

  it('sends the typed message, line breaks kept', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    await press(en.message);
    typeMessage('Closing soon.\nSalamat po.');
    await press(en.send);
    expect(server.sent).toEqual([
      {
        path: COMMANDS('s1'),
        body: { type: 'message', message: 'Closing soon.\nSalamat po.' },
        key: SOME_KEY,
      },
    ]);
    expect(says(en.sent.message)).toBe(true);
  });

  it.each([
    ['empty', '   '],
    ['301 characters', 'a'.repeat(301)],
    ['a control character', 'hello\u0007'],
    ['a text direction override', 'hello\u202eolleh'],
  ])('does not send a message that the contract refuses: %s', async (_, text) => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    await press(en.message);
    typeMessage(text);
    await press(en.send);
    expect(server.sent).toEqual([]);
    const box = within(dialog()).getByRole('textbox', { name: en.messageText });
    expect(box.getAttribute('aria-invalid')).toBe('true');
    expect(box.getAttribute('aria-describedby')).toBeTruthy();
  });

  it('sends a message of 300 characters outside the basic plane', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    await press(en.message);
    typeMessage('\u{1F600}'.repeat(300));
    await press(en.send);
    expect(server.sent).toHaveLength(1);
  });

  it.each(['restart', 'shutdown'] as const)('%s after the confirmation', async (type) => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    await press(en[type]);
    await press(en[type]);
    expect(server.sent).toEqual([{ path: COMMANDS('s1'), body: { type }, key: SOME_KEY }]);
    expect(says(en.sent[type])).toBe(true);
  });

  it.each([
    [FREE, 's1', en.maintenanceOn, 'maintenance', en.maintenanceStarted],
    ['PC-04', 's4', en.maintenanceOff, 'in_service', en.maintenanceEnded],
  ])('maintenance from %s', async (name, station, label, serviceState, done) => {
    const server = standIn();
    await openMap(server);
    await openSeat(name);
    await press(label);
    await press(label);
    expect(server.sent).toEqual([
      { path: STATE(station), body: { version: 3, serviceState }, key: SOME_KEY },
    ]);
    expect(says(done)).toBe(true);
  });

  it('offers what fits the state of the seat', async () => {
    const server = standIn();
    await openMap(server);
    const control = ['message', 'restart', 'shutdown', 'wake'] as const;
    await openSeat(FREE);
    expect(offered()).toEqual(labels('signIn', 'lock', 'maintenanceOn', ...control));
    await press(resources.en.common.close);
    await openSeat(TAKEN);
    expect(offered()).toEqual(labels('signOut', 'lock', 'maintenanceOn', ...control));
    await press(resources.en.common.close);
    await openSeat('PC-03');
    expect(offered()).toEqual(labels('signIn', 'unlock', 'maintenanceOn', ...control));
    await press(resources.en.common.close);
    await openSeat('PC-04');
    expect(offered()).toEqual(labels('signIn', 'lock', 'maintenanceOff', ...control));
  });

  it('can wake a PC that is offline', async () => {
    const server = standIn();
    server.seats.mnl![0] = seat(1, { status: 'offline' });
    await openMap(server);
    await openSeat(FREE);
    await press(en.wake);
    expect(server.sent.map((s) => s.body)).toEqual([{ type: 'wake' }]);
  });

  it('does not change the map before the server says so', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    await press(en.lock);
    await press(resources.en.common.close);
    expect(tile(FREE).textContent).toContain(resources.en.hosts.map.status.idle);
  });
});

// ---------------------------------------------------------------- criterion 2

const CONFIRMED = [
  ['signOut', TAKEN],
  ['restart', TAKEN],
  ['shutdown', FREE],
  ['maintenanceOn', FREE],
  ['maintenanceOff', 'PC-04'],
] as const;

describe('P2-26.2 sign out, restart, shut down and maintenance ask first', () => {
  it.each(CONFIRMED)('%s sends nothing until confirmed', async (action, name) => {
    const server = standIn();
    await openMap(server);
    await openSeat(name);
    await press(en[action]);
    expect(server.sent).toEqual([]);
    expect(dialog().textContent).toContain('?');
    await press(resources.en.common.cancel);
    expect(server.sent).toEqual([]);
    // Back at the actions, and asked again the next time.
    await press(en[action]);
    await userEvent.keyboard('{Escape}');
    await settle();
    noDialog();
    expect(server.sent).toEqual([]);
    await openSeat(name);
    await press(en[action]);
    expect(server.sent).toEqual([]);
  });

  it('names who will be signed out', async () => {
    const server = standIn();
    await openMap(server);
    for (const action of ['signOut', 'restart', 'shutdown'] as const) {
      await openSeat(TAKEN);
      await press(en[action]);
      expect(says(fill(en.confirm[action], 'Ana Cruz')), action).toBe(true);
      await press(resources.en.common.close);
    }
  });

  it('starts on Cancel, so Enter pressed twice by mistake does nothing', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(TAKEN);
    button(en.restart).focus();
    await userEvent.keyboard('{Enter}');
    await settle();
    expect(document.activeElement).toBe(button(resources.en.common.cancel));
    await userEvent.keyboard('{Enter}');
    await settle();
    expect(server.sent).toEqual([]);
  });
});

describe('P2-26.2 a button cannot be double submitted', () => {
  /** Presses the same button twice before React has rendered, and again afterwards. */
  async function hammer(node: () => HTMLElement) {
    const first = node();
    act(() => {
      first.click();
      first.click();
    });
    await settle();
    fireEvent.click(first);
    await settle();
  }

  it.each([
    ['lock', FREE, [], en.lock],
    ['unlock', 'PC-03', [], en.unlock],
    ['wake', FREE, [], en.wake],
    ['guest sign-in', FREE, [en.signIn], en.signInGuest],
    ['sign out', TAKEN, [en.signOut], en.signOut],
    ['restart', TAKEN, [en.restart], en.restart],
    ['shut down', FREE, [en.shutdown], en.shutdown],
    ['maintenance on', FREE, [en.maintenanceOn], en.maintenanceOn],
    ['maintenance off', 'PC-04', [en.maintenanceOff], en.maintenanceOff],
  ])('%s', async (_, name, steps, last) => {
    const server = standIn();
    await openMap(server);
    await openSeat(name);
    for (const step of steps) await press(step);
    server.hold = true;
    await hammer(() => button(last));
    expect(server.sent).toHaveLength(1);
    server.release();
    await settle();
    expect(server.sent).toHaveLength(1);
  });

  it('member sign-in, also with another member pressed while waiting', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    await press(en.signIn);
    const bea = await within(dialog()).findByRole('button', { name: /Bea Santos/ });
    server.hold = true;
    await hammer(() => bea);
    fireEvent.click(within(dialog()).getByRole('button', { name: /Carlo Reyes/ }));
    fireEvent.click(button(en.signInGuest));
    await settle();
    expect(server.sent).toHaveLength(1);
  });

  it('message, by button and by submitting the form again', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    await press(en.message);
    typeMessage('Hello');
    server.hold = true;
    const form = within(dialog()).getByRole('textbox').closest('form')!;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    await settle();
    fireEvent.submit(form);
    await settle();
    expect(server.sent).toHaveLength(1);
  });

  it('no second action starts while the first is under way', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    server.hold = true;
    await press(en.lock);
    for (const label of [en.wake, en.restart, en.maintenanceOn, en.message]) {
      fireEvent.click(button(label));
    }
    await settle();
    expect(server.sent).toHaveLength(1);
    expect(button(en.wake).getAttribute('aria-disabled')).toBe('true');
    server.release();
    await settle();
    expect(says(en.applied.lock)).toBe(true);
  });
});

// ---------------------------------------------------------------- criterion 3

const REFUSALS: [Code, number, string, string[]][] = [
  ['station_offline', 409, FREE, ['message']],
  ['station_offline', 409, TAKEN, ['restart', 'restart']],
  ['station_offline', 409, FREE, ['signIn', 'signInGuest']],
  ['station_in_use', 409, FREE, ['signIn', 'signInGuest']],
  ['station_in_use', 409, FREE, ['maintenanceOn', 'maintenanceOn']],
  ['station_unavailable', 409, FREE, ['signIn', 'signInGuest']],
  ['member_in_use', 409, FREE, ['signIn', 'Bea Santos']],
  ['member_disabled', 409, FREE, ['signIn', 'Bea Santos']],
  ['guest_sign_in_off', 409, FREE, ['signIn', 'signInGuest']],
  ['station_has_no_pc', 409, FREE, ['wake']],
  ['wake_unavailable', 409, FREE, ['wake']],
  ['station_retired', 409, FREE, ['lock']],
  ['branch_already_archived', 409, FREE, ['lock']],
  ['stale_version', 409, TAKEN, ['signOut', 'signOut']],
  ['stale_version', 409, FREE, ['maintenanceOn', 'maintenanceOn']],
  ['forbidden', 403, FREE, ['lock']],
];

async function perform(steps: string[], language: Language) {
  const t = resources[language].hosts.action;
  for (const step of steps) {
    if (step === 'Bea Santos') {
      const row = await within(dialog()).findByRole('button', { name: /Bea Santos/ });
      fireEvent.click(row);
      await settle();
      continue;
    }
    if (step === 'message') {
      await press(t.message);
      fireEvent.change(within(dialog()).getByRole('textbox'), { target: { value: 'Hi' } });
      await press(t.send);
      continue;
    }
    await press(t[step as 'lock']);
  }
}

describe('P2-26.3 refusals are explained in the operator language', () => {
  for (const language of LANGUAGES) {
    it.each(REFUSALS)(`${language}: %s (%i) at %s after %j`, async (code, status, name, steps) => {
      const server = standIn();
      await openMap(server, language);
      await openSeat(name);
      server.refuse(code, status);
      await perform(steps, language);
      expect(server.sent).toHaveLength(1);
      const errors = resources[language].errors;
      const expected = (errors.problem as Record<string, string>)[code];
      expect(expected, `no ${language} text for ${code}`).toBeTruthy();
      expect(expected).not.toBe(errors.unknown);
      expect(alerts()).toContain(expected);
      expect(dialog().textContent).not.toContain('SERVER-DETAIL');
      expect(dialog().textContent).not.toContain(code);
    });
  }

  it('each refusal has its own words, and Filipino is not English', () => {
    const codes = [...new Set(REFUSALS.map(([code]) => code))];
    for (const language of LANGUAGES) {
      const problem = resources[language].errors.problem as Record<string, string>;
      expect(new Set(codes.map((code) => problem[code])).size).toBe(codes.length);
    }
    for (const code of codes) {
      expect((resources.fil.errors.problem as Record<string, string>)[code]).not.toBe(
        (resources.en.errors.problem as Record<string, string>)[code],
      );
    }
    expect(resources.en.errors.problem.station_offline).toMatch(/not connected|offline/i);
    expect(resources.en.errors.problem.station_in_use).toMatch(/signed in|in use/i);
  });

  for (const language of LANGUAGES) {
    it.each(['message', 'restart', 'shutdown'] as const)(
      `${language}: expired %s comes as a 200 and is reported as not delivered`,
      async (type) => {
        const server = standIn();
        await openMap(server, language);
        await openSeat(FREE);
        server.replies.push({ status: 200, body: { commandId: 'c', type, status: 'expired' } });
        await perform(type === 'message' ? ['message'] : [type, type], language);
        const t = resources[language].hosts.action;
        expect(alerts()).toContain(t.expired[type]);
        expect(says(t.sent[type])).toBe(false);
        expect(resources.fil.hosts.action.expired[type]).not.toBe(en.expired[type]);

        // Trying again is a new action with a new key (ADR 0027).
        await perform(type === 'message' ? ['message'] : [type, type], language);
        expect(server.sent).toHaveLength(2);
        expect(server.sent[1]!.key).not.toBe(server.sent[0]!.key);
        expect(says(t.sent[type])).toBe(true);
      },
    );
  }

  it('a stale version reads the map again, and the next try uses the new version and key', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(TAKEN);
    const reads = () => server.gets.filter((url) => url.includes('/live-map')).length;
    const before = reads();
    server.refuse('stale_version');
    server.seats.mnl![1] = { ...server.seats.mnl![1]!, session: session('ses-ana', 'Ana Cruz', 6) };
    await perform(['signOut', 'signOut'], 'en');
    expect(reads()).toBeGreaterThan(before);
    await press(en.signOut);
    expect(server.sent.map((s) => s.body)).toEqual([{ version: 5 }, { version: 6 }]);
    expect(server.sent[1]!.key).not.toBe(server.sent[0]!.key);
  });
});

// ---------------------------------------------------------------- criterion 4

const CONTROL = ['lock', 'message', 'restart', 'shutdown', 'wake', 'maintenanceOn'] as const;

describe('P2-26.4 only permitted actions are shown', () => {
  it('hosts.view alone: a seat has no actions', async () => {
    await openMap(standIn({ grants: everywhere('hosts.view', 'customers.view') }));
    for (const name of [FREE, TAKEN, 'PC-03', 'PC-04']) expect(seatButton(name)).toBeNull();
  });

  it('sessions.manage alone: sign in and sign out only', async () => {
    const server = standIn({
      grants: everywhere('hosts.view', 'sessions.manage', 'customers.view'),
    });
    await openMap(server);
    await openSeat(FREE);
    expect(offered()).toEqual(labels('signIn'));
    await press(resources.en.common.close);
    await openSeat(TAKEN);
    expect(offered()).toEqual(labels('signOut'));
  });

  it('hosts.control alone: commands and maintenance, no sign in or out', async () => {
    const server = standIn({ grants: everywhere('hosts.view', 'hosts.control') });
    await openMap(server);
    await openSeat(TAKEN);
    expect(offered()).toEqual(labels(...CONTROL));
    await press(resources.en.common.close);
    await openSeat(FREE);
    expect(offered()).toEqual(labels(...CONTROL));
  });

  it('permissions count in the branch they are held in', async () => {
    const server = standIn({
      grants: [
        ...everywhere('hosts.view'),
        ...only('ceb', 'hosts.control', 'sessions.manage', 'customers.view'),
      ],
    });
    await openMap(server);
    for (const name of [FREE, TAKEN]) expect(seatButton(name)).toBeNull();
    fireEvent.change(screen.getByLabelText(resources.en.shell.branchSwitcher), {
      target: { value: 'ceb' },
    });
    await waitFor(() => expect(tile('CEB-07')).toBeTruthy());
    await openSeat('CEB-07');
    expect(offered()).toEqual(labels('signIn', ...CONTROL));
  });

  it('each branch gets its own part: sessions in one, control in the other', async () => {
    const server = standIn({
      grants: [
        ...everywhere('hosts.view'),
        ...only('mnl', 'sessions.manage', 'customers.view'),
        ...only('ceb', 'hosts.control'),
      ],
    });
    await openMap(server);
    await openSeat(FREE);
    expect(offered()).toEqual(labels('signIn'));
  });

  it('without customers.view only a guest can be signed in, and members are not read', async () => {
    const server = standIn({ grants: everywhere('hosts.view', 'sessions.manage') });
    await openMap(server);
    await openSeat(FREE);
    await press(en.signIn);
    expect(button(en.signInGuest)).toBeTruthy();
    expect(within(dialog()).queryByRole('searchbox')).toBeNull();
    expect(within(dialog()).queryByRole('button', { name: /Bea Santos/ })).toBeNull();
    expect(server.gets.filter((url) => url.includes('/customers'))).toEqual([]);
  });

  it('customers.view held in another branch is enough to pick a member (ADR 0027)', async () => {
    const server = standIn({
      grants: [
        ...everywhere('hosts.view'),
        ...only('mnl', 'sessions.manage'),
        ...only('ceb', 'customers.view'),
      ],
    });
    await openMap(server);
    await openSeat(FREE);
    await signInMember('Bea Santos');
    expect(server.sent[0]!.body).toEqual({ kind: 'member', customerId: 'm1' });
  });

  it('with guest sign-in off there is no guest button', async () => {
    const server = standIn({ guests: false });
    await openMap(server);
    await openSeat(FREE);
    await press(en.signIn);
    expect(await within(dialog()).findByRole('button', { name: /Bea Santos/ })).toBeTruthy();
    noButton(en.signInGuest);
  });

  it('with guest sign-in off and no customers.view there is no sign-in at all', async () => {
    const server = standIn({
      guests: false,
      grants: everywhere('hosts.view', 'sessions.manage'),
    });
    await openMap(server);
    await openSeat(FREE);
    noButton(en.signIn);
    noButton(en.signInGuest);
  });

  it.each([
    ['a command', FREE, ['lock']],
    ['a confirmed restart', TAKEN, ['restart', 'restart']],
    ['a confirmed sign-out', TAKEN, ['signOut', 'signOut']],
  ])('a permission taken away meanwhile is hidden after %s is refused', async (_, name, steps) => {
    const server = standIn();
    await openMap(server);
    await openSeat(name);
    server.permissions = everywhere('hosts.view');
    server.refuse('forbidden', 403);
    await perform(steps, 'en');
    await settle();
    await settle();
    // Nothing the operator may no longer do is still offered, in the dialog or on the map.
    const open = screen.queryByRole('dialog');
    if (open) {
      for (const label of [en.signOut, en.lock, en.restart, en.shutdown, en.wake]) {
        expect(within(open).queryByRole('button', { name: label }), label).toBeNull();
      }
    }
    expect(seatButton(FREE)).toBeNull();
  });

  it.each([
    ['sign-out', 'hosts.control', 'signOut', ['signOut', 'signOut']],
    ['restart', 'sessions.manage', 'restart', ['restart', 'restart']],
  ] as const)(
    'one permission of two taken away during a %s question hides that button',
    async (_, kept, gone, steps) => {
      const server = standIn();
      await openMap(server);
      await openSeat(TAKEN);
      server.permissions = everywhere('hosts.view', kept);
      server.refuse('forbidden', 403);
      await perform([...steps], 'en');
      await settle();
      await settle();
      noButton(en[gone]);
    },
  );
});

// ---------------------------------------------------------------- the seat changes meanwhile

describe('rule 11: the seat changes while the dialog is open', () => {
  const bob = { status: 'in_use' as const, session: session('ses-bob', 'Bob Lim', 1) };

  it('the offered actions follow the seat', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    await server.change(seat(1, bob));
    expect(button(en.signOut)).toBeTruthy();
    noButton(en.signIn);
    expect(says('Bob Lim')).toBe(true);
  });

  it.each(['signOut', 'restart', 'shutdown'] as const)(
    '%s confirmed for one person never hits the next one',
    async (action) => {
      const server = standIn();
      await openMap(server);
      await openSeat(TAKEN);
      await press(en[action]);
      await server.change(seat(2, bob));
      fireEvent.click(button(en[action]));
      await settle();
      expect(server.sent).toEqual([]);
      expect(alerts()).toContain(en.changed);
    },
  );

  it('a restart asked for a free seat is held back when someone sits down', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    await press(en.restart);
    await server.change(seat(1, bob));
    fireEvent.click(button(en.restart));
    await settle();
    expect(server.sent).toEqual([]);
  });

  it('when the person leaves during a sign-out question, it does not say someone else came', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(TAKEN);
    await press(en.signOut);
    await server.change(seat(2));
    fireEvent.click(button(en.signOut));
    await settle();
    expect(server.sent).toEqual([]);
    // The seat is empty: "Someone else is at this seat now" would be untrue.
    expect(dialog().textContent).not.toMatch(/someone else is at this seat/i);
  });

  it('a seat that leaves the map offers nothing', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    await server.change(seat(1), true);
    noButton(en.lock);
    expect(says(resources.en.hosts.seatGone)).toBe(true);
  });
});

// ---------------------------------------------------------------- idempotency

describe('rules 10 and 11: no answer, then again', () => {
  const ACTIONS: [string, string, string[]][] = [
    ['lock', FREE, ['lock']],
    ['wake', FREE, ['wake']],
    ['restart', TAKEN, ['restart', 'restart']],
    ['shut down', FREE, ['shutdown', 'shutdown']],
    ['guest sign-in', FREE, ['signIn', 'signInGuest']],
    ['sign out', TAKEN, ['signOut', 'signOut']],
    ['maintenance', FREE, ['maintenanceOn', 'maintenanceOn']],
    ['message', FREE, ['message']],
  ];

  /** The api-client tries three times before it gives up. */
  const gaveUp = () =>
    waitFor(() => expect(alerts()).toContain(resources.en.operators.retrySafe), { timeout: 5000 });

  it.each(ACTIONS)(
    '%s is repeated with the same key',
    { timeout: 20_000 },
    async (_, name, steps) => {
      const server = standIn();
      await openMap(server);
      await openSeat(name);
      server.down = true;
      await perform(steps, 'en');
      await gaveUp();
      // The last step is the button that sends.
      const last = steps.at(-1)!;
      const label = last === 'message' ? en.send : en[last as 'lock'];
      const first = server.sent.length;
      await press(label);
      await gaveUp();
      expect(server.sent.length).toBeGreaterThan(first);
      server.down = false;
      await press(label);
      await waitFor(() => expect(alerts()).toBe(''));
      expect(new Set(server.sent.map((s) => s.key)).size).toBe(1);
      expect(server.sent[0]!.key).toBeTruthy();
      expect(new Set(server.sent.map((s) => JSON.stringify([s.path, s.body]))).size).toBe(1);
    },
  );

  it('after an answer, the same action is a new one with a new key', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    await press(en.lock);
    await press(en.lock);
    await press(en.wake);
    expect(new Set(server.sent.map((s) => s.key)).size).toBe(3);
  });

  it('a changed message after no answer gets a new key', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    server.down = true;
    await perform(['message'], 'en');
    await gaveUp();
    server.down = false;
    typeMessage('Something else');
    await press(en.send);
    expect(server.sent.at(-1)!.key).not.toBe(server.sent[0]!.key);
  });

  it('another seat gets its own key', async () => {
    const server = standIn();
    await openMap(server);
    await openSeat(FREE);
    server.down = true;
    await press(en.lock);
    await gaveUp();
    server.down = false;
    await press(resources.en.common.close);
    await openSeat(TAKEN);
    await press(en.lock);
    expect(server.sent.at(-1)!.key).not.toBe(server.sent[0]!.key);
  });
});

// ---------------------------------------------------------------- keyboard

describe('keyboard', () => {
  async function tabTo(node: () => HTMLElement) {
    for (let i = 0; i < 60; i++) {
      if (document.activeElement === node()) return;
      await userEvent.tab();
    }
    throw new Error('Not reachable with Tab');
  }

  it('a seat opens with Enter, an action runs, Escape returns to the seat', async () => {
    const server = standIn();
    await openMap(server);
    await tabTo(() => seatButton(FREE)!);
    await userEvent.keyboard('{Enter}');
    await settle();
    expect(dialog().contains(document.activeElement)).toBe(true);
    await tabTo(() => button(en.lock));
    await userEvent.keyboard(' ');
    await settle();
    expect(server.sent).toHaveLength(1);
    expect(dialog().contains(document.activeElement)).toBe(true);
    await userEvent.keyboard('{Escape}');
    await settle();
    noDialog();
    expect(document.activeElement).toBe(seatButton(FREE));
  });

  it('confirms a sign-out and signs in a member without a pointer', async () => {
    const server = standIn();
    await openMap(server);
    await tabTo(() => seatButton(TAKEN)!);
    await userEvent.keyboard('{Enter}');
    await settle();
    await tabTo(() => button(en.signOut));
    await userEvent.keyboard('{Enter}');
    await settle();
    await tabTo(() => button(en.signOut));
    await userEvent.keyboard('{Enter}');
    await settle();
    expect(server.sent).toHaveLength(1);
    expect(dialog().contains(document.activeElement)).toBe(true);
    await userEvent.keyboard('{Escape}');
    await settle();

    await tabTo(() => seatButton(FREE)!);
    await userEvent.keyboard('{Enter}');
    await settle();
    await tabTo(() => button(en.signIn));
    await userEvent.keyboard('{Enter}');
    await settle();
    await tabTo(() => within(dialog()).getByRole('searchbox'));
    await userEvent.keyboard('bea{Enter}');
    await settle();
    await tabTo(() => within(dialog()).getByRole('button', { name: /Bea Santos/ }));
    await userEvent.keyboard('{Enter}');
    await settle();
    expect(server.sent.at(-1)!.body).toEqual({ kind: 'member', customerId: 'm1' });
    expect(dialog().contains(document.activeElement)).toBe(true);
  });
});
