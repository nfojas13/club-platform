/**
 * P2-36 acceptance tests: managing added PCs, written from the task's criteria, ADRs 0019/0023/0027
 * and the contract. The real App, AuthStore and api-client run; only the network is a fake server.
 */
import type { FetchLike } from '@club/api-client';
import { PERMISSION_KEYS, resources, type components } from '@club/ui-shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app/App';
import { routes } from '../src/app/routes';
import { createWebClient } from '../src/auth/client';
import { AuthStore } from '../src/auth/store';

type Grant = components['schemas']['PermissionGrant'];
type Device = components['schemas']['Device'];
type Station = components['schemas']['Station'];
type SetupCode = components['schemas']['SetupCode'];
type Key = (typeof PERMISSION_KEYS)[number];
type Answer = { status: number; body?: unknown } | 'offline';

const { hosts: en, errors } = resources.en;
const d = en.devices;
const s = en.setup;

const everywhere = (...keys: Key[]): Grant[] =>
  keys.map((permission) => ({ permission, allBranches: true }));
const inBranch = (id: string, ...keys: Key[]): Grant[] =>
  keys.map((permission) => ({ permission, allBranches: false, branchIds: [id] }));
const ALL = everywhere(...PERMISSION_KEYS);

// Obviously fake.
const SECRET = `CLUB1:club.example.test:${'Zz9_'.repeat(11).slice(0, 43)}`;
const BASE = '/branches/mnl';

const branches = [
  { id: 'mnl', code: 'MNL', name: 'Manila', status: 'active', version: 1 },
  { id: 'ceb', code: 'CEB', name: 'Cebu', status: 'active', version: 1 },
];

const dev = (id: string, number: number | undefined, extra: Partial<Device> = {}): Device => ({
  id,
  branchId: 'mnl',
  macAddress: `02:00:00:00:00:0${id.slice(1)}`,
  status: 'active',
  ...(number === undefined
    ? {}
    : { stationId: `s${number}`, stationNumber: number, stationName: `Gaming ${number}` }),
  computerName: `CLUB-PC${id.slice(1)}`,
  ipAddress: `10.1.0.${id.slice(1)}`,
  clientVersion: '1.4.2',
  duplicate: false,
  addedAt: '2027-01-01T20:30:00Z',
  version: 4,
  ...extra,
});

const seat = (number: number, extra: Partial<Station> = {}): Station => ({
  id: `s${number}`,
  branchId: 'mnl',
  number,
  name: `Gaming ${number}`,
  serviceState: 'in_service',
  lockMode: 'follow_image',
  retired: false,
  version: 2,
  ...extra,
});

const problem = (status: number, code: string): Answer => ({
  status,
  body: { type: 'about:blank', title: code, status, code },
});

interface Call {
  line: string;
  url: string;
  body: Record<string, unknown> | undefined;
  idempotencyKey: string | undefined;
}

function fakeServer(permissions: Grant[] = ALL) {
  const server = {
    permissions,
    devices: [
      dev('d2', 2, { duplicate: true }),
      dev('d1', 1),
      dev('d3', 3, { status: 'blocked' }),
      dev('d4', undefined, { status: 'removed' }),
    ] as Device[],
    stations: [
      seat(1, { deviceId: 'd1' }),
      seat(2, { deviceId: 'd2' }),
      seat(3, { deviceId: 'd3' }),
      seat(9),
    ] as Station[],
    codes: [
      { id: 'c1', branchId: 'mnl', keyId: 'aabbccdd00112233', createdAt: '2027-01-01T00:00:00Z' },
    ] as SetupCode[],
    calls: [] as Call[],
    failing: new Map<string, Answer>(),
    /** Writes are answered only when the test lets them go. */
    hold: false,
    held: [] as (() => void)[],
    sent: (line: string) => server.calls.filter((c) => c.line === line),
    writes: () =>
      server.calls.filter((c) => !c.line.startsWith('GET') && !c.line.includes('/auth/')),
    fetch: (async (url, init) => {
      const path = url.replace('/api/v1', '').split('?')[0]!;
      const line = `${init.method} ${path}`;
      const body =
        init.body === undefined ? undefined : (JSON.parse(init.body) as Record<string, unknown>);
      const headers = Object.fromEntries(
        Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
      );
      server.calls.push({ line, url, body, idempotencyKey: headers['idempotency-key'] });
      if (server.hold && init.method !== 'GET' && !path.startsWith('/auth/')) {
        await new Promise<void>((go) => server.held.push(go));
      }
      const answer = handle(line, body);
      if (answer === 'offline') throw new TypeError('offline');
      return {
        status: answer.status,
        headers: { get: () => null },
        text: () => Promise.resolve(answer.body === undefined ? '' : JSON.stringify(answer.body)),
      };
    }) satisfies FetchLike,
  };

  function handle(line: string, body: Record<string, unknown> | undefined): Answer {
    const failure = server.failing.get(line);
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
          permissions: server.permissions,
        });
      case 'GET /branches':
        return page(branches);
      case `GET ${BASE}/devices`:
        return page(server.devices);
      case `GET ${BASE}/stations`:
        return page(server.stations);
      case `GET ${BASE}/host-groups`:
        return page([{ id: 'vip', branchId: 'mnl', name: 'VIP', version: 1 }]);
      case `GET ${BASE}/setup-codes`:
        return page(server.codes);
      case `POST ${BASE}/setup-codes`: {
        const made = {
          id: 'c2',
          branchId: 'mnl',
          keyId: 'ffeeddcc99887766',
          createdAt: '2027-01-02T00:00:00Z',
        };
        server.codes = [...server.codes, made];
        return ok({ ...made, setupCode: SECRET }, 201);
      }
    }
    const revoke = /^POST \/branches\/mnl\/setup-codes\/(\w+)\/revoke$/.exec(line);
    if (revoke) {
      server.codes = server.codes.map((c) =>
        c.id === revoke[1] ? { ...c, revokedAt: '2027-01-02T01:00:00Z' } : c,
      );
      return ok(server.codes.find((c) => c.id === revoke[1]));
    }
    const device = /^POST \/branches\/mnl\/devices\/(\w+)\/(block|allow|remove|replace)$/.exec(
      line,
    );
    if (device) {
      const [, id, action] = device;
      const old = server.devices.find((x) => x.id === id)!;
      if (body?.version !== old.version) return problem(409, 'stale_version');
      const next: Device = {
        ...old,
        status: action === 'block' ? 'blocked' : action === 'remove' ? 'removed' : 'active',
        version: old.version + 1,
      };
      server.devices = server.devices.map((x) => (x.id === id ? next : x));
      return ok(next);
    }
    const station = /^PATCH \/branches\/mnl\/stations\/(\w+)$/.exec(line);
    if (station) {
      const old = server.stations.find((x) => x.id === station[1])!;
      const next = { ...old, ...body, version: old.version + 1 };
      server.stations = server.stations.map((x) => (x.id === old.id ? next : x));
      return ok(next);
    }
    return problem(404, 'not_found');
  }
  return server;
}
type Server = ReturnType<typeof fakeServer>;

function open(server: Server, path = '/pcs/devices') {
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
  vi.restoreAllMocks();
});

const PC1 = 'Seat 1: Gaming 1';
const PC3 = 'Seat 3: Gaming 3';
const REMOVED = `${d.unseated}: CLUB-PC4`;
const named = (action: string, name: string) =>
  d.actionNamed.replace('{{action}}', action).replace('{{name}}', name);
const list = () => screen.findByRole('list', { name: en.pcs });
const row = async (name: string) =>
  within(await list())
    .getByRole('heading', { name })
    .closest('li') as HTMLElement;
const dialog = () => screen.findByRole('dialog');
const inDialog = async (name: string) => within(await dialog()).getByRole('button', { name });
const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
const path = (id: string, action: string) => `POST ${BASE}/devices/${id}/${action}`;

describe('criterion 1: the PC list', () => {
  it('shows number, name, MAC, IP, client version and when it was added, by seat number', async () => {
    open(fakeServer());
    const headings = within(await list())
      .getAllByRole('heading')
      .map((h) => h.textContent);
    expect(headings).toEqual([PC1, 'Seat 2: Gaming 2', PC3, REMOVED]);

    const first = await row(PC1);
    expect(first.textContent).toContain('02:00:00:00:00:01');
    expect(first.textContent).toContain('10.1.0.1');
    expect(first.textContent).toContain('1.4.2');
    // 20:30 UTC on 1 January is 04:30 on 2 January in the club's time zone.
    expect(first.textContent).toMatch(/Jan(uary)? 2, 2027|2 Jan(uary)? 2027|1\/2\/(20)?27/);
    expect(first.textContent).toMatch(/4:30/);
  });

  it('flags only the duplicate PC', async () => {
    open(fakeServer());
    expect((await row('Seat 2: Gaming 2')).textContent).toContain(d.duplicate);
    expect((await row(PC1)).textContent).not.toContain(d.duplicate);
  });

  it('shows a PC that never reported an address or version as not reported', async () => {
    const server = fakeServer();
    const { ipAddress, clientVersion, ...bare } = dev('d1', 1);
    void ipAddress;
    void clientVersion;
    server.devices = [bare];
    open(server);
    const first = await row(PC1);
    expect(within(first).getAllByText(d.unknown)).toHaveLength(2);
  });

  it('asks for every page of the list', async () => {
    const server = fakeServer();
    const fetch = server.fetch;
    server.fetch = async (url, init) => {
      const answer = await fetch(url, init);
      if (!url.includes('/devices?')) return answer;
      const next = url.includes('cursor=next');
      return {
        ...answer,
        text: () =>
          Promise.resolve(
            JSON.stringify(
              next
                ? { items: [dev('d2', 2)], page: {} }
                : { items: [dev('d1', 1)], page: { nextCursor: 'next' } },
            ),
          ),
      };
    };
    open(server);
    expect(await row(PC1)).toBeTruthy();
    expect(await row('Seat 2: Gaming 2')).toBeTruthy();
  });
});

describe('criterion 2: actions and their confirmations', () => {
  it('offers each action only where it applies', async () => {
    open(fakeServer());
    const offered = async (name: string) =>
      within(await row(name))
        .queryAllByRole('button')
        .map((b) => b.textContent);
    expect(await offered(PC1)).toEqual([d.replace, d.block, d.remove]);
    expect(await offered(PC3)).toEqual([d.allow, d.remove]);
    expect(await offered(REMOVED)).toEqual([d.allow]);
  });

  for (const [action, id, name, label] of [
    ['block', 'd1', PC1, d.block],
    ['remove', 'd1', PC1, d.remove],
    ['allow', 'd3', PC3, d.allow],
  ] as const) {
    it(`${action}: nothing before confirming, nothing on cancel or Escape, one request on a double press`, async () => {
      const server = fakeServer();
      const { user } = open(server);
      await list();
      const press = async () =>
        user.click(screen.getByRole('button', { name: named(label, name) }));

      await press();
      expect((await dialog()).textContent).toContain(`02:00:00:00:00:0${id.slice(1)}`);
      await user.click(await inDialog(resources.en.common.cancel));
      await closed();
      await press();
      await user.keyboard('{Escape}');
      await closed();
      expect(server.writes()).toEqual([]);

      server.hold = true;
      await press();
      const confirm = await inDialog(label);
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      fireEvent.submit(confirm.closest('form')!);
      await waitFor(() => expect(server.held).toHaveLength(1));
      // Neither closing nor pressing again while it is on its way.
      await user.keyboard('{Escape}');
      await user.click(confirm);
      expect(screen.queryByRole('dialog')).not.toBeNull();
      server.held.forEach((go) => go());
      await closed();

      expect(server.writes()).toHaveLength(1);
      expect(server.sent(path(id, action))[0]!.body).toEqual({ version: 4 });
      expect(server.sent(path(id, action))[0]!.idempotencyKey).toBeTruthy();
    });
  }

  it('replace: confirms, refuses without a seat, sends the chosen seat once', async () => {
    const server = fakeServer();
    const { user } = open(server);
    await list();
    await user.click(screen.getByRole('button', { name: named(d.replace, PC1) }));
    const box = await dialog();
    const select = await within(box).findByLabelText<HTMLSelectElement>(d.replaceSeat, {
      selector: 'select',
    });
    // Not its own seat.
    expect(Array.from(select.options, (o) => o.value)).toEqual(['', 's2', 's3', 's9']);
    await user.click(await inDialog(d.replace));
    expect(server.writes()).toEqual([]);

    await user.selectOptions(select, 's9');
    server.hold = true;
    const confirm = await inDialog(d.replace);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(server.held).toHaveLength(1));
    server.held.forEach((go) => go());
    await closed();
    expect(server.writes()).toHaveLength(1);
    expect(server.sent(path('d1', 'replace'))[0]!.body).toEqual({ version: 4, stationId: 's9' });
    expect(server.sent(path('d1', 'replace'))[0]!.idempotencyKey).toBeTruthy();
  });

  it('replace: a seat with a session is refused and said; another seat gets a new key', async () => {
    const server = fakeServer();
    server.failing.set(path('d1', 'replace'), problem(409, 'station_in_use'));
    const { user } = open(server);
    await list();
    await user.click(screen.getByRole('button', { name: named(d.replace, PC1) }));
    const select = await within(await dialog()).findByLabelText(d.replaceSeat, {
      selector: 'select',
    });
    await user.selectOptions(select, 's2');
    await user.click(await inDialog(d.replace));
    expect(await within(await dialog()).findByText(errors.problem.station_in_use)).toBeTruthy();
    await user.selectOptions(select, 's9');
    await user.click(await inDialog(d.replace));
    await waitFor(() => expect(server.sent(path('d1', 'replace'))).toHaveLength(2));
    const [a, b] = server.sent(path('d1', 'replace'));
    expect(a!.idempotencyKey).not.toBe(b!.idempotencyKey);
  });

  it('allow again: the device limit is said', async () => {
    const server = fakeServer();
    server.failing.set(path('d3', 'allow'), problem(409, 'device_limit'));
    const { user } = open(server);
    await list();
    await user.click(screen.getByRole('button', { name: named(d.allow, PC3) }));
    await user.click(await inDialog(d.allow));
    expect(await within(await dialog()).findByText(errors.problem.device_limit)).toBeTruthy();
  });

  it('a lost answer: pressing again repeats the same key and version', async () => {
    const server = fakeServer();
    server.failing.set(path('d1', 'remove'), 'offline');
    const { user } = open(server);
    await list();
    await user.click(screen.getByRole('button', { name: named(d.remove, PC1) }));
    await user.click(await inDialog(d.remove));
    // api-client tries three times.
    await waitFor(() => expect(server.sent(path('d1', 'remove'))).toHaveLength(3), {
      timeout: 5000,
    });
    await within(await dialog()).findByText(resources.en.operators.retrySafe);
    server.failing.clear();
    await user.click(await inDialog(d.remove));
    await closed();
    const sent = server.sent(path('d1', 'remove'));
    expect(sent).toHaveLength(4);
    expect(new Set(sent.map((c) => c.idempotencyKey)).size).toBe(1);
  });

  it('a stale version: nothing more is sent until reload, then the new version', async () => {
    const server = fakeServer();
    const { user } = open(server);
    await list();
    await user.click(screen.getByRole('button', { name: named(d.block, PC1) }));
    await dialog();
    server.devices = server.devices.map((x) => (x.id === 'd1' ? { ...x, version: 11 } : x));
    await user.click(await inDialog(d.block));
    const box = await dialog();
    await within(box).findByText(resources.en.common.staleTitle);
    await user.click(await inDialog(d.block));
    expect(server.sent(path('d1', 'block'))).toHaveLength(1);
    await user.click(await inDialog(resources.en.common.reload));
    await waitFor(() => expect(within(box).queryByText(resources.en.common.staleTitle)).toBeNull());
    await user.click(await inDialog(d.block));
    await closed();
    const sent = server.sent(path('d1', 'block'));
    expect(sent.map((c) => c.body)).toEqual([{ version: 4 }, { version: 11 }]);
    expect(sent[0]!.idempotencyKey).not.toBe(sent[1]!.idempotencyKey);
  });

  it('a stale version after someone removed it: the confirmation no longer applies', async () => {
    const server = fakeServer();
    const { user } = open(server);
    await list();
    await user.click(screen.getByRole('button', { name: named(d.block, PC1) }));
    await dialog();
    server.devices = server.devices.map((x) =>
      x.id === 'd1' ? { ...x, status: 'removed' as const, version: 5 } : x,
    );
    await user.click(await inDialog(d.block));
    await user.click(
      await within(await dialog()).findByRole('button', { name: resources.en.common.reload }),
    );
    await within(await dialog()).findByText(d.noLonger);
    await user.click(await inDialog(d.block));
    expect(server.sent(path('d1', 'block'))).toHaveLength(1);
  });

  it('rename, renumber and change group lead from the PC to its seat and are sent', async () => {
    const server = fakeServer();
    const { user, router } = open(server);
    await user.click(
      await screen.findByRole('link', { name: d.editSeatNamed.replace('{{number}}', '1') }),
    );
    expect(router.state.location.pathname).toBe('/pcs/seats/s1');
    const name = await screen.findByLabelText(resources.en.common.name, { selector: 'input' });
    const number = screen.getByLabelText(en.number, { selector: 'input' });
    await user.clear(name);
    await user.type(name, 'Window seat');
    await user.clear(number);
    await user.type(number, '12');
    await user.selectOptions(screen.getByLabelText(en.group, { selector: 'select' }), 'vip');
    await user.click(screen.getByRole('button', { name: en.save }));
    await screen.findByText(en.seatSaved);
    expect(server.sent(`PATCH ${BASE}/stations/s1`)[0]!.body).toEqual({
      version: 2,
      name: 'Window seat',
      number: 12,
      hostGroupId: 'vip',
    });
  });
});

describe('criterion 3: setup codes', () => {
  const secretNowhere = (router: ReturnType<typeof open>['router'], store: AuthStore) => {
    const client = store.getSnapshot().queryClient;
    const kept = [
      JSON.stringify({ ...localStorage }),
      JSON.stringify({ ...sessionStorage }),
      document.cookie,
      JSON.stringify(router.state.location),
      window.location.href,
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((q) => [q.queryKey, q.state.data]),
      ),
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((m) => [m.state.variables, m.state.data]),
      ),
    ].join('\n');
    expect(kept).not.toContain('CLUB1:club.example.test');
  };

  it('says the steps for the image before and with the code', async () => {
    const { user } = open(fakeServer());
    await user.click(await screen.findByRole('button', { name: s.add }));
    const text = (await dialog()).textContent;
    for (const step of [
      s.stepSettings,
      s.stepProtect,
      s.stepCertificate,
      s.stepFastStartup,
      s.stepStart,
    ]) {
      expect(text).toContain(step);
    }
    // The setting the client service reads (apps/client-shell/README.md, Server:SetupCode).
    expect(text).toContain('"Server": { "SetupCode": "CLUB1:');
  });

  it('shows the code once, survives Escape, and forgets it everywhere on closing', async () => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level),
    );
    const server = fakeServer();
    const { user, router, store } = open(server);
    await user.click(await screen.findByRole('button', { name: s.add }));
    server.hold = true;
    const create = await inDialog(s.create);
    fireEvent.click(create);
    fireEvent.click(create);
    await waitFor(() => expect(server.held).toHaveLength(1));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeNull();
    server.held.forEach((go) => go());
    expect(await within(await dialog()).findByText(SECRET)).toBeTruthy();
    expect(server.sent(`POST ${BASE}/setup-codes`)).toHaveLength(1);
    // ADR 0027: no Idempotency-Key, no body that could be kept.
    expect(server.sent(`POST ${BASE}/setup-codes`)[0]!.idempotencyKey).toBeUndefined();
    expect(within(await dialog()).queryByRole('button', { name: s.create })).toBeNull();
    secretNowhere(router, store);

    await user.keyboard('{Escape}');
    expect(screen.queryByText(SECRET)).not.toBeNull();

    await user.click(await inDialog(s.done));
    await closed();
    expect(document.body.innerHTML).not.toContain('CLUB1:club.example.test');
    secretNowhere(router, store);
    await user.click(screen.getByRole('button', { name: s.add }));
    expect((await dialog()).textContent).not.toContain('CLUB1:club.example.test');
    await user.keyboard('{Escape}');
    await closed();
    await router.navigate('/pcs');
    await router.navigate('/pcs/devices');
    await list();
    expect(document.body.innerHTML).not.toContain('CLUB1:club.example.test');
    for (const spy of logs) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain('CLUB1:club.example.test');
    }
  });

  it.each([
    ['offline', 'offline' as const, s.unknown],
    ['503 unavailable', problem(503, 'unavailable'), s.unknown],
    ['two codes already', problem(409, 'setup_key_limit'), errors.problem.setup_key_limit],
    ['no server name', problem(503, 'not_ready'), s.noServerName],
  ])('%s: sent once only, and said', async (_name, answer, text) => {
    const server = fakeServer();
    server.failing.set(`POST ${BASE}/setup-codes`, answer);
    const { user } = open(server);
    await user.click(await screen.findByRole('button', { name: s.add }));
    await user.click(await inDialog(s.create));
    expect(await within(await dialog()).findByText(text)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 1500));
    expect(server.sent(`POST ${BASE}/setup-codes`)).toHaveLength(1);
  });

  it('forbidden while the dialog is open: it closes and says so', async () => {
    const server = fakeServer();
    server.failing.set(`POST ${BASE}/setup-codes`, problem(403, 'forbidden'));
    const { user } = open(server);
    await user.click(await screen.findByRole('button', { name: s.add }));
    await user.click(await inDialog(s.create));
    await closed();
    expect(await screen.findByText(errors.problem.forbidden)).toBeTruthy();
  });

  it('revokes only after a confirmation, once on a double press', async () => {
    const server = fakeServer();
    const { user } = open(server);
    const label = s.revokeNamed.replace('{{id}}', 'aabbccdd00112233');
    await user.click(await screen.findByRole('button', { name: label }));
    await user.click(await inDialog(resources.en.common.cancel));
    await closed();
    expect(server.writes()).toEqual([]);

    await user.click(screen.getByRole('button', { name: label }));
    server.hold = true;
    const confirm = await inDialog(s.revoke);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(server.held).toHaveLength(1));
    server.held.forEach((go) => go());
    await closed();
    expect(server.writes().map((c) => c.line)).toEqual([`POST ${BASE}/setup-codes/c1/revoke`]);
    expect(server.writes()[0]!.idempotencyKey).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: label })).toBeNull());
  });
});

describe('criterion 4: permissions', () => {
  const noActions = () => {
    for (const name of [d.replace, d.block, d.allow, d.remove, s.add, s.revoke]) {
      expect(screen.queryByRole('button', { name: new RegExp(`^${name}`) })).toBeNull();
    }
  };
  const editLinks = () => screen.queryAllByRole('link', { name: /Rename, renumber/ });
  const codeReads = (server: Server) => server.sent(`GET ${BASE}/setup-codes`);

  it('rule-10 hosts.view alone: the list only, and the codes are not even asked for', async () => {
    const server = fakeServer(everywhere('hosts.view'));
    open(server);
    await list();
    noActions();
    expect(editLinks()).toEqual([]);
    expect(codeReads(server)).toEqual([]);
  });

  it('rule-10 hosts.manage: rename, but no device actions', async () => {
    const server = fakeServer(everywhere('hosts.view', 'hosts.manage'));
    open(server);
    await list();
    noActions();
    expect(editLinks()).toHaveLength(3);
    expect(codeReads(server)).toEqual([]);
  });

  it('rule-10 devices.manage without hosts.manage: actions and codes, no rename', async () => {
    open(fakeServer(everywhere('hosts.view', 'devices.manage')));
    await list();
    expect(editLinks()).toEqual([]);
    expect(screen.getByRole('button', { name: named(d.block, PC1) })).toBeTruthy();
    expect(screen.getByRole('button', { name: s.add })).toBeTruthy();
  });

  it("rule-10 another branch's rights show nothing here", async () => {
    const server = fakeServer([
      ...inBranch('mnl', 'hosts.view'),
      ...inBranch('ceb', 'hosts.view', 'hosts.manage', 'devices.manage'),
    ]);
    open(server);
    await list();
    noActions();
    expect(editLinks()).toEqual([]);
    expect(codeReads(server)).toEqual([]);
  });

  it('rule-10 without hosts.view nothing is read or shown', async () => {
    const server = fakeServer(everywhere('devices.manage'));
    open(server);
    await screen.findByText(resources.en.shell.noPermissionTitle);
    expect(screen.queryByRole('list', { name: en.pcs })).toBeNull();
    noActions();
    expect(server.sent(`GET ${BASE}/devices`)).toEqual([]);
    expect(codeReads(server)).toEqual([]);
  });

  it('permission revoked while a confirmation is open: nothing can be sent', async () => {
    const server = fakeServer();
    const { user, store } = open(server);
    await list();
    await user.click(screen.getByRole('button', { name: named(d.remove, PC1) }));
    await dialog();
    server.permissions = everywhere('hosts.view');
    await act(() => store.check());
    const box = await dialog();
    await within(box).findByText(errors.problem.forbidden);
    await user.click(within(box).getByRole('button', { name: d.remove }));
    expect(server.writes()).toEqual([]);
  });

  it('permission revoked at the server only: the 403 closes it, says so and hides the actions', async () => {
    const server = fakeServer();
    const { user } = open(server);
    await list();
    await user.click(screen.getByRole('button', { name: named(d.remove, PC1) }));
    await dialog();
    server.permissions = everywhere('hosts.view');
    server.failing.set(path('d1', 'remove'), problem(403, 'forbidden'));
    await user.click(await inDialog(d.remove));
    await closed();
    expect(await screen.findByText(errors.problem.forbidden)).toBeTruthy();
    await waitFor(noActions);
  });

  it('permission revoked while the new code is on screen: the code leaves with the rights', async () => {
    const server = fakeServer();
    const { user, store } = open(server);
    await user.click(await screen.findByRole('button', { name: s.add }));
    await user.click(await inDialog(s.create));
    await within(await dialog()).findByText(SECRET);
    server.permissions = everywhere('hosts.view');
    await act(() => store.check());
    await closed();
    expect(document.body.innerHTML).not.toContain('CLUB1:club.example.test');
  });
});

describe('criterion 4: English and Filipino', () => {
  const flat = (node: object, prefix = ''): [string, string][] =>
    Object.entries(node).flatMap(([k, v]) =>
      typeof v === 'string'
        ? [[prefix + k, v] as [string, string]]
        : flat(v as object, `${prefix}${k}.`),
    );

  it('every new text is translated, with the same placeholders', () => {
    for (const part of ['devices', 'setup'] as const) {
      const english = new Map(flat(resources.en.hosts[part]));
      const filipino = new Map(flat(resources.fil.hosts[part]));
      expect([...filipino.keys()].sort()).toEqual([...english.keys()].sort());
      // Words used as they are in Filipino.
      const same = ['mac', 'ip', 'codeLabel'];
      for (const [key, value] of english) {
        const other = filipino.get(key)!;
        expect(other.match(/\{\{\w+\}\}/g)?.sort()).toEqual(value.match(/\{\{\w+\}\}/g)?.sort());
        const words = value.replace(/\{\{\w+\}\}/g, '');
        if (!same.includes(key) && /[a-z]{3}/i.test(words) && key !== 'code') {
          expect(other, key).not.toBe(value);
        }
      }
    }
  });

  it('no English text is left on the list, the confirmations and the code dialog', async () => {
    localStorage.setItem('club.language', 'fil');
    const fil = resources.fil.hosts;
    const server = fakeServer();
    const { user } = open(server);
    const pcs = await screen.findByRole('list', { name: fil.pcs });
    const leftovers = () => {
      const text = document.body.textContent;
      const english = [...flat(en.devices), ...flat(en.setup)]
        // Short or shared words would match inside Filipino sentences.
        .filter(
          ([key, v]) =>
            v.length > 12 &&
            !v.includes('{{') &&
            key !== 'mac' &&
            key !== 'ip' &&
            key !== 'codeLabel',
        )
        .filter(([, v]) => text.includes(v))
        .map(([key]) => key);
      return english;
    };
    expect(leftovers()).toEqual([]);
    await user.click(
      within(pcs).getAllByRole('button', { name: new RegExp(fil.devices.remove) })[0]!,
    );
    await dialog();
    expect(leftovers()).toEqual([]);
    await user.keyboard('{Escape}');
    await closed();
    await user.click(screen.getByRole('button', { name: fil.setup.add }));
    await user.click(await inDialog(fil.setup.create));
    await within(await dialog()).findByText(SECRET);
    expect(leftovers()).toEqual([]);
  });
});
