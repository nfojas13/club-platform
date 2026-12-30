/**
 * P2-23 acceptance tests: hosts, groups and PC settings, written from the task's criteria and the
 * contract. The real App, AuthStore and api-client run; only the network is a fake server.
 */
import type { FetchLike } from '@club/api-client';
import { PERMISSION_KEYS, resources, type components } from '@club/ui-shared';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../src/app/App';
import { routes } from '../src/app/routes';
import { createWebClient } from '../src/auth/client';
import { AuthStore } from '../src/auth/store';

type Grant = components['schemas']['PermissionGrant'];
type Station = components['schemas']['Station'];
type Settings = components['schemas']['PcSettings'];
type Key = (typeof PERMISSION_KEYS)[number];
type Answer = { status: number; body?: unknown } | 'offline';

const { hosts: en, common } = resources.en;
const fil = resources.fil.hosts;

// Obviously fake, with spaces: what is typed is what has to be typed at the PC.
const CODE = ' fake staff code 9431 ';

const everywhere = (...keys: Key[]): Grant[] =>
  keys.map((permission) => ({ permission, allBranches: true }));
const inBranch = (id: string, ...keys: Key[]): Grant[] =>
  keys.map((permission) => ({ permission, allBranches: false, branchIds: [id] }));
const VIEW = everywhere('hosts.view');
const ALL = everywhere(...PERMISSION_KEYS);

const branches = [
  { id: 'mnl', code: 'MNL', name: 'Manila', status: 'active', version: 1 },
  { id: 'ceb', code: 'CEB', name: 'Cebu', status: 'active', version: 1 },
];

const problem = (status: number, code: string, field?: string): Answer => ({
  status,
  body: {
    type: 'about:blank',
    title: code,
    status,
    code: field ? 'validation_failed' : code,
    ...(field ? { errors: [{ pointer: `/${field}`, code }] } : {}),
  },
});

const SETTINGS = 'PATCH /branches/mnl/pc-settings';
const STAFF = 'PUT /branches/mnl/pc-settings/staff-code';
const SEAT = 'PATCH /branches/mnl/stations/s1';

function fakeServer(
  permissions: Grant[] = ALL,
  seat: Partial<Station> = {},
  pc: Partial<Settings> = {},
) {
  let station: Station = {
    id: 's1',
    branchId: 'mnl',
    number: 1,
    name: 'PC-01',
    hostGroupId: 'vip',
    serviceState: 'in_service',
    lockMode: 'follow_image',
    retired: false,
    version: 3,
    ...seat,
  };
  let settings: Settings = {
    branchId: 'mnl',
    guestSignInEnabled: true,
    offlineTimeoutSeconds: 180,
    staffCodeSet: false,
    version: 5,
    ...pc,
  };
  const groups = [
    { id: 'vip', branchId: 'mnl', name: 'VIP', version: 1 },
    { id: 'reg', branchId: 'mnl', name: 'Regular', version: 1 },
  ];
  const calls: { line: string; url: string; body: Record<string, unknown> | undefined }[] = [];
  const failing = new Map<string, Answer>();

  /** A changed record: null removes the field, as the contract says. */
  function changed<T extends { version: number }>(record: T, body: object): T {
    const next = { ...record, ...body, version: record.version + 1 } as Record<string, unknown>;
    for (const key of Object.keys(next)) if (next[key] === null) delete next[key];
    return next as T;
  }

  function handle(line: string, body: Record<string, unknown> | undefined): Answer {
    const failure = failing.get(line);
    if (failure) return failure;
    const ok = (value: unknown, status = 200): Answer => ({ status, body: value });
    const page = (items: unknown[]) => ok({ items, page: {} });
    switch (line) {
      case 'POST /auth/refresh':
        return ok({
          accessToken: `h.${btoa(JSON.stringify({ sid: 's' }))}.s`,
          accessTokenExpiresAt: '2030-01-01T00:00:00Z',
        });
      case 'GET /auth/me':
        return ok({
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
          branches,
          permissions,
        });
      case 'GET /branches':
        return page(branches);
      case 'GET /branches/mnl/stations':
        return page([station]);
      case 'GET /branches/mnl/host-groups':
        return page(groups);
      case 'POST /branches/mnl/host-groups':
        return ok({ id: 'new', branchId: 'mnl', name: body?.name, version: 1 }, 201);
      case 'GET /branches/mnl/pc-settings':
        return ok(settings);
      case SETTINGS:
        settings = changed(settings, { ...body });
        return ok(settings);
      case STAFF:
        settings = changed(settings, { staffCodeSet: true });
        return ok(settings);
      case SEAT:
        station = changed(station, { ...body });
        return ok(station);
      default:
        return problem(404, 'not_found');
    }
  }

  const fetch: FetchLike = (url, init) => {
    const line = `${init.method} ${url.replace('/api/v1', '').split('?')[0]}`;
    const body =
      init.body === undefined ? undefined : (JSON.parse(init.body) as Record<string, unknown>);
    calls.push({ line, url, body });
    const answer = handle(line, body);
    if (answer === 'offline') return Promise.reject(new TypeError('offline'));
    return Promise.resolve({
      status: answer.status,
      headers: { get: () => null },
      text: () => Promise.resolve(answer.body === undefined ? '' : JSON.stringify(answer.body)),
    });
  };
  return {
    fetch,
    calls,
    failing,
    sent: (line: string) => calls.filter((call) => call.line === line),
    writes: () => calls.filter((c) => !c.line.startsWith('GET') && !c.line.includes('/auth/')),
  };
}
type Server = ReturnType<typeof fakeServer>;

function open(server: Server, path: string) {
  const client = createWebClient({
    fetch: server.fetch,
    auth: { platform: 'web', lock: (work) => work() },
  });
  const store = new AuthStore(client);
  void store.start();
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<App router={router} auth={store} />);
  return { router, store, user: userEvent.setup() };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const button = (name: string) => screen.findByRole('button', { name });
const input = (label: string) =>
  screen.findByLabelText<HTMLInputElement>(label, { selector: 'input' });
const select = (label: string) =>
  screen.findByLabelText<HTMLSelectElement>(label, { selector: 'select' });
const noButton = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull();
const noControls = () => {
  expect(document.querySelectorAll('main input, main select, main form')).toHaveLength(0);
};
const lockOptions = async () =>
  Array.from((await select(en.lockMode)).options, (option) => option.value);
const settled = () =>
  waitFor(() => expect(screen.queryByText(common.saving)).toBeNull(), { timeout: 8000 });

// ---------------------------------------------------------------- permissions

describe('rule-10 the operator sees only the actions they may take', () => {
  it('hosts.view alone: seats, groups and settings are read only', async () => {
    const server = fakeServer(VIEW);
    const { router } = open(server, '/pcs/seats/s1');
    expect(await screen.findByText(en.follow_image)).toBeTruthy();
    noControls();
    noButton(en.save);
    noButton(en.removeSeat);

    await router.navigate('/pcs/groups');
    expect(await screen.findByText('VIP')).toBeTruthy();
    noControls();
    noButton(en.addGroup);
    noButton(en.saveName);
    noButton(en.deleteGroup);

    await router.navigate('/pcs/settings');
    expect(await screen.findByText(en.staffCodeNotSet)).toBeTruthy();
    expect(screen.getByText('180')).toBeTruthy();
    noControls();
    noButton(en.save);
    noButton(en.setStaffCode);
    expect(server.writes()).toEqual([]);
  });

  it('hosts.manage without devices.manage: no lock off, no trial release, no settings', async () => {
    const server = fakeServer(everywhere('hosts.view', 'hosts.manage'));
    const { router, user } = open(server, '/pcs/seats/s1');
    expect(await lockOptions()).toEqual(['follow_image', 'lock_on']);
    expect(screen.queryByLabelText(en.trialMinutes)).toBeNull();
    expect(screen.queryByRole('checkbox', { name: en.endTrial })).toBeNull();
    await user.selectOptions(await select(en.lockMode), 'lock_on');
    await user.click(await button(en.save));
    expect(await screen.findByText(en.seatSaved)).toBeTruthy();
    expect(server.sent(SEAT).map((c) => c.body)).toEqual([{ version: 3, lockMode: 'lock_on' }]);

    await router.navigate('/pcs/settings');
    expect(await screen.findByText(en.staffCodeNotSet)).toBeTruthy();
    noControls();
    noButton(en.setStaffCode);
  });

  it('hosts.manage alone may close a PC again: lock back on the image, trial ended', async () => {
    const server = fakeServer(everywhere('hosts.view', 'hosts.manage'), {
      lockMode: 'lock_off',
      trialReleaseMinutes: 10,
    });
    const { user } = open(server, '/pcs/seats/s1');
    await user.selectOptions(await select(en.lockMode), 'follow_image');
    await user.click(screen.getByRole('checkbox', { name: en.endTrial }));
    expect(screen.queryByLabelText(en.trialMinutes)).toBeNull();
    await user.click(await button(en.save));
    expect(await screen.findByText(en.seatSaved)).toBeTruthy();
    expect(server.sent(SEAT).map((c) => c.body)).toEqual([
      { version: 3, lockMode: 'follow_image', trialReleaseMinutes: null },
    ]);
    // Once closed, this operator cannot open it again.
    expect(await lockOptions()).toEqual(['follow_image', 'lock_on']);
  });

  it('devices.manage without hosts.manage: settings and staff code, but no seat or group change', async () => {
    const server = fakeServer(everywhere('hosts.view', 'devices.manage'));
    const { router } = open(server, '/pcs/settings');
    expect(await input(en.offlineTimeout)).toBeTruthy();
    expect(await input(en.newStaffCode)).toBeTruthy();
    await router.navigate('/pcs/seats/s1');
    expect(await screen.findByText(en.follow_image)).toBeTruthy();
    noControls();
    noButton(en.removeSeat);
    await router.navigate('/pcs/groups');
    expect(await screen.findByText('VIP')).toBeTruthy();
    noControls();
  });

  it('manage permissions held in another branch only do not count here', async () => {
    const server = fakeServer([...VIEW, ...inBranch('ceb', 'hosts.manage', 'devices.manage')]);
    const { router } = open(server, '/pcs/seats/s1');
    expect(await screen.findByText(en.follow_image)).toBeTruthy();
    noControls();
    noButton(en.removeSeat);
    await router.navigate('/pcs/settings');
    expect(await screen.findByText(en.staffCodeNotSet)).toBeTruthy();
    noControls();
    await router.navigate('/pcs/groups');
    expect(await screen.findByText('VIP')).toBeTruthy();
    noControls();
  });

  it.each(['/pcs', '/pcs/groups', '/pcs/settings', '/pcs/seats/s1'])(
    'without hosts.view in this branch %s shows and asks for nothing',
    async (path) => {
      const server = fakeServer(inBranch('ceb', 'hosts.view', 'hosts.manage', 'devices.manage'));
      open(server, path);
      expect(await screen.findByText(resources.en.shell.noPermissionTitle)).toBeTruthy();
      noControls();
      expect(server.calls.filter((c) => c.line.includes('/branches/mnl/'))).toEqual([]);
    },
  );
});

// ---------------------------------------------------------------- seats and groups

describe('seats, lock switch, trial release and groups', () => {
  it('devices.manage with hosts.manage: lock off and a trial release are sent', async () => {
    const server = fakeServer();
    const { user } = open(server, '/pcs/seats/s1');
    expect(await lockOptions()).toEqual(['follow_image', 'lock_on', 'lock_off']);
    await user.selectOptions(await select(en.lockMode), 'lock_off');
    await user.type(await input(en.trialMinutes), '5');
    await user.click(await button(en.save));
    expect(await screen.findByText(en.seatSaved)).toBeTruthy();
    expect(server.sent(SEAT).map((c) => c.body)).toEqual([
      { version: 3, lockMode: 'lock_off', trialReleaseMinutes: 5 },
    ]);
  });

  it.each(['0', '61', '1.5'])('a trial release of %s minutes is not sent', async (minutes) => {
    const server = fakeServer();
    const { user } = open(server, '/pcs/seats/s1');
    await user.type(await input(en.trialMinutes), minutes);
    await user.click(await button(en.save));
    expect((await input(en.trialMinutes)).getAttribute('aria-invalid')).toBe('true');
    expect(server.writes()).toEqual([]);
  });

  it('a group is added to the branch', async () => {
    const server = fakeServer();
    const { user } = open(server, '/pcs/groups');
    await user.type(await input(en.groupName), 'Stage');
    await user.click(await button(en.addGroup));
    expect(await screen.findByText(en.groupAdded)).toBeTruthy();
    expect(server.sent('POST /branches/mnl/host-groups')[0]?.body).toEqual({ name: 'Stage' });
  });
});

// ---------------------------------------------------------------- PC settings

describe('PC settings are sent as chosen', () => {
  const save = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await button(en.save));
    await screen.findByText(en.settingsSaved);
  };

  it('guest sign-in, offline timeout and the group for new PCs, changed fields only', async () => {
    const server = fakeServer();
    const { user } = open(server, '/pcs/settings');
    const guest = () => screen.findByRole('checkbox', { name: en.guestSignIn });

    await user.click(await guest());
    await save(user);
    await user.clear(await input(en.offlineTimeout));
    await user.type(await input(en.offlineTimeout), '600');
    await save(user);
    await user.selectOptions(await select(en.defaultGroup), 'reg');
    await save(user);
    await user.selectOptions(await select(en.defaultGroup), '');
    await save(user);
    await user.click(await guest());
    await user.clear(await input(en.offlineTimeout));
    await user.type(await input(en.offlineTimeout), '60');
    await save(user);

    expect(server.sent(SETTINGS).map((c) => c.body)).toEqual([
      { version: 5, guestSignInEnabled: false },
      { version: 6, offlineTimeoutSeconds: 600 },
      { version: 7, defaultHostGroupId: 'reg' },
      { version: 8, defaultHostGroupId: null },
      { version: 9, guestSignInEnabled: true, offlineTimeoutSeconds: 60 },
    ]);
  });

  it.each(['59', '601', '', '90.5'])('an offline timeout of "%s" is not sent', async (value) => {
    const server = fakeServer();
    const { user } = open(server, '/pcs/settings');
    const field = await input(en.offlineTimeout);
    await user.clear(field);
    if (value) await user.type(field, value);
    await user.click(await button(en.save));
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(server.writes()).toEqual([]);
  });
});

// ---------------------------------------------------------------- staff unlock code

describe('the staff unlock code is write-only and is not kept', { timeout: 30_000 }, () => {
  type App = ReturnType<typeof open>;

  function expectNotKept({ store, router }: App, server: Server) {
    const { queryClient } = store.getSnapshot();
    const area = (storage: Storage) =>
      Array.from({ length: storage.length }, (_, i) => storage.getItem(storage.key(i)!));
    const queries = queryClient.getQueryCache().getAll();
    // The cache is the one the screens use, or finding nothing in it would mean nothing.
    expect(queries.length).toBeGreaterThan(0);
    const all = JSON.stringify({
      queries: queries.map((q) => [q.queryKey, q.state.data, String(q.state.error)]),
      mutations: queryClient
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
      local: area(localStorage),
      session: area(sessionStorage),
      cookie: document.cookie,
      router: [router.state.location, router.state.actionData, router.state.loaderData],
      history: window.history.state as unknown,
      urls: server.calls.map((c) => c.url),
    });
    expect(all).not.toContain(CODE.trim());
    expect(all).not.toContain(encodeURIComponent(CODE.trim()));
    expect(document.body.innerHTML).not.toContain(CODE.trim());
    for (const field of document.querySelectorAll('input')) {
      expect(field.value).not.toContain(CODE.trim());
    }
  }

  async function send(app: App) {
    await app.user.type(await input(en.newStaffCode), CODE);
    await app.user.click(await button(en.setStaffCode));
  }

  it('is sent exactly as typed, from a hidden field that is left empty', async () => {
    const server = fakeServer();
    const app = open(server, '/pcs/settings');
    const field = await input(en.newStaffCode);
    expect(field.type).toBe('text');
    expect(field.hasAttribute('data-masked')).toBe(true);
    expect(field.autocomplete).toBe('off');
    await app.user.click(screen.getByRole('checkbox', { name: en.showCode }));
    await send(app);
    expect(await screen.findByText(en.staffCodeSaved)).toBeTruthy();
    expect(server.sent(STAFF).map((c) => c.body)).toEqual([{ version: 5, staffCode: CODE }]);
    expect(await screen.findByText(en.staffCodeSet)).toBeTruthy();
    expect((await input(en.newStaffCode)).value).toBe('');
    expect((await input(en.newStaffCode)).hasAttribute('data-masked')).toBe(true);
    expectNotKept(app, server);
    await app.router.navigate('/pcs');
    await app.router.navigate('/pcs/settings');
    expect((await input(en.newStaffCode)).value).toBe('');
    expectNotKept(app, server);
  });

  it.each<[string, Answer, string]>([
    ['a network error', 'offline', resources.en.operators.outcomeUnknown],
    ['a 500', problem(500, 'internal_error'), resources.en.operators.outcomeUnknown],
    ['a 503', problem(503, 'unavailable'), resources.en.operators.outcomeUnknown],
    ['a weak code', problem(400, 'password_too_weak', 'staffCode'), en.staffCodeWeak],
    ['a stale version', problem(409, 'stale_version'), en.staffCodeStale],
    ['a 403', problem(403, 'forbidden'), resources.en.errors.problem.forbidden],
  ])('is dropped after %s', async (_name, failure, message) => {
    const server = fakeServer();
    server.failing.set(STAFF, failure);
    const app = open(server, '/pcs/settings');
    await send(app);
    expect(await screen.findByText(message, {}, { timeout: 8000 })).toBeTruthy();
    await settled();
    expect((await input(en.newStaffCode)).value).toBe('');
    expectNotKept(app, server);
  });

  it.each(['1234567', 'x'.repeat(65)])('a code of the wrong length is not sent', async (code) => {
    const server = fakeServer();
    const { user } = open(server, '/pcs/settings');
    await user.type(await input(en.newStaffCode), code);
    await user.click(await button(en.setStaffCode));
    expect((await input(en.newStaffCode)).getAttribute('aria-invalid')).toBe('true');
    expect(server.writes()).toEqual([]);
  });
});

// ---------------------------------------------------------------- languages

describe('texts in English and Filipino', () => {
  const leaves = (value: unknown): string[] =>
    typeof value === 'string' ? [value] : Object.values(value as object).flatMap(leaves);

  /** English texts that have a different Filipino one: none may be on a Filipino screen. */
  const englishOnly = () => {
    const filipino = new Set(leaves(resources.fil));
    return new Set(leaves(resources.en).filter((text) => !filipino.has(text)));
  };

  function visible(): string[] {
    const found: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) found.push(n.textContent ?? '');
    for (const element of document.querySelectorAll('[aria-label], [title], [placeholder]')) {
      for (const name of ['aria-label', 'title', 'placeholder']) {
        found.push(element.getAttribute(name) ?? '');
      }
    }
    return found.map((text) => text.trim()).filter(Boolean);
  }

  it('every seat, group and setting text exists in both, translated', () => {
    expect(Object.keys(fil).sort()).toEqual(Object.keys(en).sort());
    const same = (Object.keys(en) as (keyof typeof en)[]).filter((key) => en[key] === fil[key]);
    // Words used as they are in Filipino.
    const borrowed = ['branch', 'maintenance', 'lockMode', 'staffCode', 'trialOn'];
    expect(same.filter((key) => !borrowed.includes(key))).toEqual([]);
  });

  it.each([
    ['/pcs', ['PC-01', fil.seats]],
    ['/pcs/groups', [fil.addGroup, fil.deleteGroup]],
    ['/pcs/settings', [fil.guestSignIn, fil.setStaffCode, fil.staffCodeNotSet]],
    ['/pcs/seats/s1', [fil.trialMinutes, fil.removeSeat, fil.follow_image]],
  ])('%s is in Filipino', async (path, expected) => {
    localStorage.setItem('club.language', 'fil');
    open(fakeServer(ALL, { trialReleaseMinutes: 5 }), path);
    for (const text of expected) {
      await waitFor(() => expect(visible().join('\n')).toContain(text));
    }
    const english = englishOnly();
    expect(visible().filter((text) => english.has(text))).toEqual([]);
    // Texts with a value in them, which the list above cannot match.
    expect(visible().join('\n')).not.toMatch(/Seat \d|No PC/);
  });
});
