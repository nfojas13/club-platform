// The PC list, its actions and the setup codes against a stand-in server, through the real
// api-client.
import type { FetchLike } from '@club/api-client';
import { PERMISSION_KEYS, resources, type components } from '@club/ui-shared';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { createMemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../app/App';
import { routes } from '../app/routes';
import { createWebClient } from '../auth/client';
import { AuthStore } from '../auth/store';

type Grant = components['schemas']['PermissionGrant'];
type Device = components['schemas']['Device'];
type SetupCode = components['schemas']['SetupCode'];

const { hosts: en, common, errors } = resources.en;
const d = en.devices;

const grants = (...keys: (typeof PERMISSION_KEYS)[number][]): Grant[] =>
  keys.map((permission) => ({ permission, allBranches: true }));
const everything = grants(...PERMISSION_KEYS);
const BASE = '/branches/mnl';
const SECRET = `CLUB1:club.example:${'k'.repeat(43)}`;

interface Call {
  key: string;
  url: string;
  body?: Record<string, unknown>;
  headers: Record<string, string>;
}
type Answer = { status: number; body?: unknown } | 'offline';

const problem = (status: number, code: string): Answer => ({
  status,
  body: { type: 'about:blank', title: code, status, code },
});

const pc: Device = {
  id: 'd1',
  branchId: 'mnl',
  macAddress: 'aa:bb:cc:dd:ee:01',
  status: 'active',
  stationId: 's1',
  stationNumber: 1,
  stationName: 'PC 1',
  ipAddress: '10.0.0.5',
  clientVersion: '0.2.0',
  duplicate: true,
  addedAt: '2027-01-01T02:00:00Z',
  version: 3,
};

function fakeServer(permissions: Grant[]) {
  const server = {
    devices: [pc] as Device[],
    codes: [
      { id: 'c1', branchId: 'mnl', keyId: '0011223344556677', createdAt: '2027-01-01T00:00:00Z' },
    ] as SetupCode[],
    calls: [] as Call[],
    /** While set, writes are answered only once it resolves. */
    gate: undefined as Promise<void> | undefined,
    answers: new Map<string, Answer[]>(),
    sent: (key: string) => server.calls.filter((call) => call.key === key),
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
    branches: [{ id: 'mnl', code: 'MNL', name: 'Manila', status: 'active', version: 1 }],
    permissions,
  };
  const page = (items: unknown[]) => ({ status: 200, body: { items, page: {} } });
  const station = (id: string, number: number, deviceId?: string) => ({
    id,
    branchId: 'mnl',
    number,
    name: `PC ${number}`,
    serviceState: 'in_service',
    lockMode: 'follow_image',
    retired: false,
    version: 1,
    ...(deviceId ? { deviceId } : {}),
  });

  function handle({ key }: Call): Answer {
    const queued = server.answers.get(key)?.shift();
    if (queued) return queued;
    if (key === 'POST /auth/refresh') {
      const token = `h.${btoa(JSON.stringify({ sid: 's' }))}.s`;
      return {
        status: 200,
        body: { accessToken: token, accessTokenExpiresAt: '2030-01-01T00:00:00Z' },
      };
    }
    if (key === 'GET /auth/me') return { status: 200, body: me };
    if (key === `GET ${BASE}/devices`) return page(server.devices);
    if (key === `GET ${BASE}/stations`) return page([station('s1', 1, 'd1'), station('s2', 2)]);
    if (key === `GET ${BASE}/setup-codes`) return page(server.codes);
    if (key === `POST ${BASE}/setup-codes`) {
      const made = { ...server.codes[0]!, id: 'c2', keyId: '8899aabbccddeeff' };
      server.codes = [...server.codes, made];
      return { status: 201, body: { ...made, setupCode: SECRET } };
    }
    if (key === `POST ${BASE}/setup-codes/c1/revoke`) {
      server.codes = [{ ...server.codes[0]!, revokedAt: '2027-01-02T00:00:00Z' }];
      return { status: 200, body: server.codes[0] };
    }
    const change = /\/devices\/d1\/(block|allow|remove|replace)$/.exec(key)?.[1];
    if (change) {
      const status = change === 'block' ? 'blocked' : change === 'remove' ? 'removed' : 'active';
      server.devices = [{ ...server.devices[0]!, status, version: 4 }];
      return { status: 200, body: server.devices[0] };
    }
    return problem(404, 'not_found');
  }

  const fetch: FetchLike = (url, init) => {
    const call: Call = {
      key: `${init.method} ${url.replace('/api/v1', '').split('?')[0]}`,
      url,
      headers: init.headers,
      ...(init.body === undefined ? {} : { body: JSON.parse(init.body) as Call['body'] }),
    };
    server.calls.push(call);
    const answer = handle(call);
    if (answer === 'offline') return Promise.reject(new TypeError('offline'));
    const response = {
      status: answer.status,
      headers: { get: () => null },
      text: () => Promise.resolve(answer.body === undefined ? '' : JSON.stringify(answer.body)),
    };
    const gate = init.method === 'GET' ? undefined : server.gate;
    return gate ? gate.then(() => response) : Promise.resolve(response);
  };
  return { server, fetch };
}

function open(permissions: Grant[] = everything) {
  const { server, fetch } = fakeServer(permissions);
  const auth = new AuthStore(
    createWebClient({ fetch, auth: { platform: 'web', lock: (work) => work() } }),
  );
  void auth.start();
  const router = createMemoryRouter(routes, { initialEntries: ['/pcs/devices'] });
  render(<App router={router} auth={auth} />);
  /** What the 15 s refresh does. */
  const poll = () => act(() => auth.getSnapshot().queryClient.refetchQueries());
  return { server, router, poll, user: userEvent.setup() };
}

const button = (name: string) => screen.getByRole('button', { name });
const findButton = (name: string) => screen.findByRole('button', { name });
const named = (action: string) => `${action}: Seat 1: PC 1`;
const inDialog = () => within(screen.getByRole('dialog'));

async function expectAccessible() {
  const result = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } });
  expect(result.violations.map((violation) => violation.id)).toEqual([]);
}

describe('added PCs', () => {
  it('lists a PC with its address, version, time added and the duplicate flag', async () => {
    open();
    expect(await screen.findByText('aa:bb:cc:dd:ee:01')).toBeTruthy();
    for (const text of ['Seat 1: PC 1', '10.0.0.5', '0.2.0', d.duplicate, d.active]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    expect(screen.getByText(/2027/, { selector: 'dd' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /seat 1/ }).getAttribute('href')).toBe('/pcs/seats/s1');
    await expectAccessible();
  });

  it('shows a viewer the list without actions or setup codes', async () => {
    const { server } = open(grants('hosts.view'));
    expect(await screen.findByText('aa:bb:cc:dd:ee:01')).toBeTruthy();
    for (const action of [d.replace, d.block, d.remove]) {
      expect(screen.queryByRole('button', { name: named(action) })).toBeNull();
    }
    expect(screen.queryByRole('button', { name: en.setup.add })).toBeNull();
    expect(screen.queryByRole('link', { name: /seat 1/ })).toBeNull();
    expect(server.sent(`GET ${BASE}/setup-codes`)).toEqual([]);
  });

  it('says when there are none, and when the list cannot be read', async () => {
    const { server, user } = open();
    server.answers.set(`GET ${BASE}/devices`, [
      'offline',
      'offline',
      'offline',
      { status: 200, body: { items: [], page: {} } },
    ]);
    // The api-client tries a read three times before it says so.
    await user.click(await screen.findByRole('button', { name: common.retry }, { timeout: 3000 }));
    expect(await screen.findByText(d.none)).toBeTruthy();
  });

  it('blocks after a confirmation, sending the version and a key, once', async () => {
    const { server, user } = open();
    await user.click(await findButton(named(d.block)));
    expect(server.sent(`POST ${BASE}/devices/d1/block`)).toEqual([]);
    await user.dblClick(inDialog().getByRole('button', { name: d.block }));
    expect(await screen.findByText(d.blockedNow)).toBeTruthy();
    const calls = server.sent(`POST ${BASE}/devices/d1/block`);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ version: 3 });
    expect(calls[0]!.headers['Idempotency-Key']).toBeTruthy();
    expect(await findButton(named(d.allow))).toBeTruthy();
  });

  it('repeats the key after an unknown outcome', async () => {
    const { server, user } = open();
    server.answers.set(`POST ${BASE}/devices/d1/remove`, ['offline', 'offline', 'offline']);
    await user.click(await findButton(named(d.remove)));
    await user.click(inDialog().getByRole('button', { name: d.remove }));
    const retrySafe = resources.en.operators.retrySafe;
    expect(await screen.findByText(retrySafe, undefined, { timeout: 3000 })).toBeTruthy();
    await user.click(inDialog().getByRole('button', { name: d.remove }));
    expect(await screen.findByText(d.removedNow)).toBeTruthy();
    const keys = server
      .sent(`POST ${BASE}/devices/d1/remove`)
      .map((call) => call.headers['Idempotency-Key']);
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(1);
  });

  it('asks for a reload after a stale version, then sends the new one', async () => {
    const { server, user } = open();
    server.answers.set(`POST ${BASE}/devices/d1/block`, [problem(409, 'stale_version')]);
    await user.click(await findButton(named(d.block)));
    server.devices = [{ ...pc, version: 7 }];
    await user.click(inDialog().getByRole('button', { name: d.block }));
    await user.click(await findButton(common.reload));
    await waitFor(() => expect(screen.queryByRole('button', { name: common.reload })).toBeNull());
    await user.click(inDialog().getByRole('button', { name: d.block }));
    expect(await screen.findByText(d.blockedNow)).toBeTruthy();
    expect(server.sent(`POST ${BASE}/devices/d1/block`)[1]!.body).toEqual({ version: 7 });
  });

  it('closes the confirmation and says so when the server forbids it', async () => {
    const { server, user } = open();
    server.answers.set(`POST ${BASE}/devices/d1/block`, [problem(403, 'forbidden')]);
    await user.click(await findButton(named(d.block)));
    await user.click(inDialog().getByRole('button', { name: d.block }));
    expect(await screen.findByText(errors.problem.forbidden)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('replaces only once a seat is chosen', async () => {
    const { server, user } = open();
    await user.click(await findButton(named(d.replace)));
    const select = await screen.findByLabelText(d.replaceSeat);
    await user.click(inDialog().getByRole('button', { name: d.replace }));
    expect(screen.getByText(errors.field.required)).toBeTruthy();
    expect(server.sent(`POST ${BASE}/devices/d1/replace`)).toEqual([]);
    await expectAccessible();
    await user.selectOptions(select, 's2');
    await user.click(inDialog().getByRole('button', { name: d.replace }));
    expect(await screen.findByText(d.replaced)).toBeTruthy();
    expect(server.sent(`POST ${BASE}/devices/d1/replace`)[0]!.body).toEqual({
      version: 3,
      stationId: 's2',
    });
  });

  it('shows the address of the PC a replacement removes', async () => {
    const { server, user } = open();
    server.devices = [
      pc,
      { ...pc, id: 'd2', macAddress: 'aa:bb:cc:dd:ee:02', stationId: 's2', stationNumber: 2 },
    ];
    await user.click(await findButton(named(d.replace)));
    const old = d.replacedPc.replace('{{mac}}', 'aa:bb:cc:dd:ee:02');
    const select = await screen.findByLabelText(d.replaceSeat);
    expect(screen.queryByText(old)).toBeNull();
    await user.selectOptions(select, 's2');
    expect(screen.getByText(old)).toBeTruthy();
  });

  it('can send a replacement again after the list shows the PC on the chosen seat', async () => {
    const { server, poll, user } = open();
    server.answers.set(`POST ${BASE}/devices/d1/replace`, ['offline', 'offline', 'offline']);
    await user.click(await findButton(named(d.replace)));
    await user.selectOptions(await screen.findByLabelText(d.replaceSeat), 's2');
    await user.click(inDialog().getByRole('button', { name: d.replace }));
    const retrySafe = resources.en.operators.retrySafe;
    await screen.findByText(retrySafe, undefined, { timeout: 3000 });
    server.devices = [
      { ...pc, stationId: 's2', stationNumber: 2, stationName: 'PC 2', version: 4 },
    ];
    await poll();
    expect(screen.getByLabelText<HTMLSelectElement>(d.replaceSeat).value).toBe('s2');
    await user.click(inDialog().getByRole('button', { name: d.replace }));
    expect(await screen.findByText(d.replaced)).toBeTruthy();
    const sent = server.sent(`POST ${BASE}/devices/d1/replace`);
    expect(new Set(sent.map((call) => call.headers['Idempotency-Key'])).size).toBe(1);
    expect(sent.at(-1)!.body).toEqual({ version: 3, stationId: 's2' });
  });

  it.each([
    ['block', 'blocked', d.block, d.blockedNow],
    ['remove', 'removed', d.remove, d.removedNow],
  ] as const)(
    '%s: a list that already shows it done neither interrupts nor stops the retry',
    async (action, status, label, said) => {
      const { server, poll, user } = open();
      const route = `POST ${BASE}/devices/d1/${action}`;
      await user.click(await findButton(named(label)));

      // In flight.
      let release = () => {};
      server.gate = new Promise((resolve) => (release = resolve));
      server.answers.set(route, [problem(500, 'internal_error')]);
      await user.click(inDialog().getByRole('button', { name: label }));
      server.devices = [{ ...pc, status, version: 4 }];
      await poll();
      expect(screen.queryByText(d.noLonger)).toBeNull();

      // No answer.
      release();
      server.gate = undefined;
      const retrySafe = resources.en.operators.retrySafe;
      expect(await screen.findByText(retrySafe)).toBeTruthy();
      expect(screen.queryByText(d.noLonger)).toBeNull();
      await user.click(inDialog().getByRole('button', { name: label }));
      expect(await screen.findByText(said)).toBeTruthy();
    },
  );

  it('allows a removed PC again only after a confirmation', async () => {
    const { server, user } = open();
    const unseated = { ...pc };
    delete unseated.stationId;
    delete unseated.stationName;
    delete unseated.stationNumber;
    server.devices = [{ ...unseated, status: 'removed', computerName: 'OLD' }];
    await user.click(await findButton(`${d.allow}: ${d.unseated}: OLD`));
    expect(screen.getByText(d.allowRemovedBody)).toBeTruthy();
    await user.click(inDialog().getByRole('button', { name: d.allow }));
    expect(await screen.findByText(d.allowedNow)).toBeTruthy();
  });
});

describe('setup codes', () => {
  it('shows a new code once, keeps it nowhere and forgets it on closing', async () => {
    const { server, router, user } = open();
    await user.click(await findButton(en.setup.add));
    await expectAccessible();
    await user.dblClick(inDialog().getByRole('button', { name: en.setup.create }));
    expect(await screen.findByText(SECRET)).toBeTruthy();
    const calls = server.sent(`POST ${BASE}/setup-codes`);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers['Idempotency-Key']).toBeUndefined();
    await expectAccessible();

    await user.click(inDialog().getByRole('button', { name: en.setup.copy }));
    expect(await screen.findByText(en.setup.copied)).toBeTruthy();
    expect(await navigator.clipboard.readText()).toBe(SECRET);

    // Escape must not lose it.
    await user.keyboard('{Escape}');
    expect(screen.getByText(SECRET)).toBeTruthy();
    expect(router.state.location.pathname).toBe('/pcs/devices');
    expect(router.state.location.search).toBe('');
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(SECRET);

    await user.click(inDialog().getByRole('button', { name: en.setup.done }));
    expect(screen.queryByText(SECRET)).toBeNull();
    await user.click(button(en.setup.add));
    expect(screen.queryByText(SECRET)).toBeNull();
  });

  it('brings the new code into view, without putting focus on Copy', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const { user } = open();
    await user.click(await findButton(en.setup.add));
    await user.click(inDialog().getByRole('button', { name: en.setup.create }));
    const code = await screen.findByText(SECRET);
    const block = screen.getByRole('group', { name: en.setup.once });
    expect(document.activeElement).toBe(block);
    expect(scroll.mock.contexts).toEqual([block]);
    expect(code.getAttribute('translate')).toBe('no');
    expect(screen.getByText(en.setup.keyId.replace('{{id}}', '8899aabbccddeeff'))).toBeTruthy();
    expect(screen.getByText(en.setup.pasteHint)).toBeTruthy();
    // An Enter still held down copies nothing.
    const write = vi.spyOn(navigator.clipboard, 'writeText');
    await user.keyboard('{Enter}');
    expect(write).not.toHaveBeenCalled();
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it.each([
    ['two live codes', problem(409, 'setup_key_limit'), errors.problem.setup_key_limit],
    ['no server name', problem(503, 'not_ready'), en.setup.noServerName],
    ['a lost connection', 'offline' as const, en.setup.unknown],
  ])('explains %s', async (_name, answer, shown) => {
    const { server, user } = open();
    server.answers.set(`POST ${BASE}/setup-codes`, [answer]);
    await user.click(await findButton(en.setup.add));
    await user.click(inDialog().getByRole('button', { name: en.setup.create }));
    expect(await screen.findByText(shown)).toBeTruthy();
  });

  it('revokes after a confirmation, with a key', async () => {
    const { server, user } = open();
    await user.click(await findButton('Revoke code 0011223344556677'));
    expect(server.sent(`POST ${BASE}/setup-codes/c1/revoke`)).toEqual([]);
    await user.click(inDialog().getByRole('button', { name: en.setup.revoke }));
    expect(await screen.findByText(en.setup.revoked)).toBeTruthy();
    expect(
      server.sent(`POST ${BASE}/setup-codes/c1/revoke`)[0]!.headers['Idempotency-Key'],
    ).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: /Revoke code/ })).toBeNull());
  });
});
