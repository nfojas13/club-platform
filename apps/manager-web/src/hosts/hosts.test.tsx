// The seat, group and PC settings screens against a stand-in server, through the real api-client.
import type { FetchLike } from '@club/api-client';
import { PERMISSION_KEYS, resources, type components } from '@club/ui-shared';
import { QueryClient } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { createMemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../app/App';
import { routes } from '../app/routes';
import { createWebClient } from '../auth/client';
import { AuthStore } from '../auth/store';

type Grant = components['schemas']['PermissionGrant'];
type Station = components['schemas']['Station'];
type Settings = components['schemas']['PcSettings'];
type Group = components['schemas']['HostGroup'];

const { hosts: en, common, errors } = resources.en;

const grants = (...keys: (typeof PERMISSION_KEYS)[number][]): Grant[] =>
  keys.map((permission) => ({ permission, allBranches: true }));
const everything = grants(...PERMISSION_KEYS);
const BASE = '/branches/mnl';

interface Call {
  key: string;
  url: string;
  body?: Record<string, unknown>;
  headers: Record<string, string>;
}
type Answer = { status: number; body?: unknown } | 'offline';

const problem = (status: number, code: string, errorsAt?: string): Answer => ({
  status,
  body: {
    type: 'about:blank',
    title: code,
    status,
    code,
    ...(errorsAt ? { errors: [{ pointer: '/staffCode', code: errorsAt }] } : {}),
  },
});

function fakeServer(permissions: Grant[] = everything) {
  const server = {
    station: {
      id: 's1',
      branchId: 'mnl',
      number: 1,
      name: 'PC 1',
      serviceState: 'in_service',
      lockMode: 'follow_image',
      retired: false,
      version: 1,
    } as Station,
    settings: {
      branchId: 'mnl',
      guestSignInEnabled: true,
      offlineTimeoutSeconds: 180,
      staffCodeSet: false,
      version: 1,
    } as Settings,
    groups: [{ id: 'vip', branchId: 'mnl', name: 'VIP', version: 1 }] as Group[],
    calls: [] as Call[],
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

  function handle({ key, body }: Call): Answer {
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
    if (key === `GET ${BASE}/stations`) return page([server.station]);
    if (key === `GET ${BASE}/host-groups`) return page(server.groups);
    if (key === `GET ${BASE}/pc-settings`) return { status: 200, body: server.settings };
    if (key === `PATCH ${BASE}/stations/s1`) {
      server.station = { ...server.station, ...(body as Partial<Station>), version: 2 };
      return { status: 200, body: server.station };
    }
    if (key === `DELETE ${BASE}/stations/s1`) return { status: 204 };
    if (key === `POST ${BASE}/host-groups`) {
      const added = { id: 'new', branchId: 'mnl', name: String(body?.name), version: 1 };
      server.groups = [...server.groups, added];
      return { status: 201, body: added };
    }
    if (key === `PATCH ${BASE}/pc-settings`) {
      server.settings = { ...server.settings, ...(body as Partial<Settings>), version: 2 };
      return { status: 200, body: server.settings };
    }
    if (key === `PUT ${BASE}/pc-settings/staff-code`) {
      server.settings = { ...server.settings, staffCodeSet: true, version: 2 };
      return { status: 200, body: server.settings };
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
    return Promise.resolve({
      status: answer.status,
      headers: { get: () => null },
      text: () => Promise.resolve(answer.body === undefined ? '' : JSON.stringify(answer.body)),
    });
  };
  return { server, fetch };
}

function open(path: string, permissions?: Grant[]) {
  const { server, fetch } = fakeServer(permissions);
  const auth = new AuthStore(
    createWebClient({ fetch, auth: { platform: 'web', lock: (work) => work() } }),
  );
  void auth.start();
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<App router={router} auth={auth} />);
  return { server, router, user: userEvent.setup() };
}

const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label);
const button = (name: string) => screen.getByRole('button', { name });
const findButton = (name: string) => screen.findByRole('button', { name });
const noButton = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull();

async function expectAccessible() {
  const result = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } });
  expect(result.violations.map((violation) => violation.id)).toEqual([]);
}

describe('seats', () => {
  it('lists the seats of the chosen branch', async () => {
    open('/pcs');
    expect(await screen.findByRole('link', { name: /PC 1/ })).toBeTruthy();
    expect(screen.getByText(en.noPc)).toBeTruthy();
    await expectAccessible();
  });

  it('sends only what was changed, with the version', async () => {
    const { server, user } = open('/pcs/seats/s1');
    await findButton(en.save);
    await user.selectOptions(field(en.group), 'vip');
    await user.selectOptions(field(en.lockMode), 'lock_off');
    await user.type(field(en.trialMinutes), '15');
    await user.click(button(en.save));
    expect(await screen.findByText(en.seatSaved)).toBeTruthy();
    expect(server.sent(`PATCH ${BASE}/stations/s1`)[0]!.body).toEqual({
      version: 1,
      hostGroupId: 'vip',
      lockMode: 'lock_off',
      trialReleaseMinutes: 15,
    });
    await expectAccessible();
  });

  it('does not offer to open a PC without devices.manage, but can end a trial release', async () => {
    const { server, user } = open('/pcs/seats/s1', grants('hosts.view', 'hosts.manage'));
    server.station = { ...server.station, trialReleaseMinutes: 5 };
    await findButton(en.save);
    expect(screen.queryByRole('option', { name: en.lock_off })).toBeNull();
    expect(screen.queryByLabelText(en.trialMinutes)).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: en.endTrial }));
    await user.click(button(en.save));
    await waitFor(() =>
      expect(server.sent(`PATCH ${BASE}/stations/s1`)[0]?.body).toEqual({
        version: 1,
        trialReleaseMinutes: null,
      }),
    );
  });

  it('shows a viewer the seat without any action', async () => {
    open('/pcs/seats/s1', grants('hosts.view'));
    expect(await screen.findByText(en.follow_image)).toBeTruthy();
    noButton(en.save);
    noButton(en.removeSeat);
  });

  it('keeps what was typed after a 409 and sends again only after a reload', async () => {
    const { server, user } = open('/pcs/seats/s1');
    await findButton(en.save);
    await user.clear(field(common.name));
    await user.type(field(common.name), 'Corner');
    server.answers.set(`PATCH ${BASE}/stations/s1`, [problem(409, 'stale_version')]);
    server.station = { ...server.station, name: 'Other', version: 4 };
    await user.click(button(en.save));
    await user.click(await findButton(common.reload));
    expect(field(common.name).value).toBe('Corner');
    await user.click(button(en.save));
    expect(await screen.findByText(en.seatSaved)).toBeTruthy();
    expect(server.sent(`PATCH ${BASE}/stations/s1`)[1]!.body).toEqual({
      version: 4,
      name: 'Corner',
    });
  });

  it('forgets a typed value once it is what is saved, so a later change is not undone', async () => {
    const { server, user } = open('/pcs/seats/s1');
    await findButton(en.save);
    await user.clear(field(common.name));
    await user.type(field(common.name), 'Corner');
    // Someone else saves the same name; a 409 and Reload bring it here.
    server.answers.set(`PATCH ${BASE}/stations/s1`, [problem(409, 'stale_version')]);
    server.station = { ...server.station, name: 'Corner', version: 2 };
    await user.click(button(en.save));
    await user.click(await findButton(common.reload));
    await waitFor(() => expect(screen.queryByRole('button', { name: common.reload })).toBeNull());
    // Then it is changed again, which the next reload must show, not overwrite.
    server.station = { ...server.station, name: 'Window', version: 3 };
    server.answers.set(`PATCH ${BASE}/stations/s1`, [problem(409, 'stale_version')]);
    await user.selectOptions(field(en.group), 'vip');
    await user.click(button(en.save));
    await user.click(await findButton(common.reload));
    await waitFor(() => expect(field(common.name).value).toBe('Window'));
    await user.click(button(en.save));
    expect(await screen.findByText(en.seatSaved)).toBeTruthy();
    expect(server.sent(`PATCH ${BASE}/stations/s1`).at(-1)!.body).toEqual({
      version: 3,
      hostGroupId: 'vip',
    });
  });

  it('shows what is saved under the selects after a reload', async () => {
    const { server, user } = open('/pcs/seats/s1');
    await findButton(en.save);
    await user.selectOptions(field(en.lockMode), 'lock_on');
    server.answers.set(`PATCH ${BASE}/stations/s1`, [problem(409, 'stale_version')]);
    server.station = { ...server.station, lockMode: 'lock_off', hostGroupId: 'vip', version: 2 };
    await user.click(button(en.save));
    await user.click(await findButton(common.reload));
    const saved = (value: string) => en.savedNow.replace('{{value}}', value);
    expect(await screen.findByText(saved(en.lock_off))).toBeTruthy();
    expect(screen.getByText(saved('VIP'))).toBeTruthy();
  });

  it('says when the groups cannot be loaded, and tries again', async () => {
    const { server, fetch } = fakeServer();
    server.station = { ...server.station, hostGroupId: 'vip' };
    server.answers.set(`GET ${BASE}/host-groups`, ['offline', 'offline', 'offline', 'offline']);
    const auth = new AuthStore(
      createWebClient({ fetch, auth: { platform: 'web', lock: (work) => work() } }),
    );
    void auth.start();
    render(<App router={createMemoryRouter(routes, { initialEntries: ['/pcs'] })} auth={auth} />);
    const user = userEvent.setup();
    const retry = await screen.findByRole('button', { name: common.retry }, { timeout: 10_000 });
    server.answers.clear();
    await user.click(retry);
    expect(await screen.findByText(/VIP/)).toBeTruthy();
  }, 15_000);

  it('removes a seat without a PC after a confirmation', async () => {
    const { server, router, user } = open('/pcs/seats/s1');
    await user.click(await findButton(en.removeSeat));
    const confirm = screen.getAllByRole('button', { name: en.removeSeat }).at(-1)!;
    await user.click(confirm);
    await waitFor(() => expect(router.state.location.pathname).toBe('/pcs'));
    expect(server.sent(`DELETE ${BASE}/stations/s1`)[0]!.url).toContain('version=1');
    expect(await screen.findByText(en.seatRemoved)).toBeTruthy();
  });
});

describe('groups', () => {
  it('adds a group with an idempotency key', async () => {
    const { server, user } = open('/pcs/groups');
    await findButton(en.addGroup);
    await user.type(screen.getAllByLabelText(en.groupName)[0]!, 'Arena');
    await user.dblClick(button(en.addGroup));
    expect(await screen.findByText(en.groupAdded)).toBeTruthy();
    const sent = server.sent(`POST ${BASE}/host-groups`);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers['Idempotency-Key']).toBeTruthy();
    await expectAccessible();
  });

  it('shows the names only without hosts.manage', async () => {
    open('/pcs/groups', grants('hosts.view'));
    expect(await screen.findByText('VIP')).toBeTruthy();
    noButton(en.addGroup);
    noButton(en.saveName);
  });
});

describe('PC settings', () => {
  it('saves guest sign-in, offline timeout and the group for new PCs', async () => {
    const { server, user } = open('/pcs/settings');
    await findButton(en.save);
    await user.click(screen.getByRole('checkbox', { name: en.guestSignIn }));
    await user.clear(field(en.offlineTimeout));
    await user.type(field(en.offlineTimeout), '30');
    await user.click(button(en.save));
    expect(screen.getByText(errors.field.too_small)).toBeTruthy();
    await user.clear(field(en.offlineTimeout));
    await user.type(field(en.offlineTimeout), '300');
    await user.selectOptions(field(en.defaultGroup), 'vip');
    await user.click(button(en.save));
    expect(await screen.findByText(en.settingsSaved)).toBeTruthy();
    expect(server.sent(`PATCH ${BASE}/pc-settings`).map((call) => call.body)).toEqual([
      {
        version: 1,
        guestSignInEnabled: false,
        offlineTimeoutSeconds: 300,
        defaultHostGroupId: 'vip',
      },
    ]);
    await expectAccessible();
  });

  it('empties the staff code as soon as it is sent', async () => {
    const { server, user } = open('/pcs/settings');
    await findButton(en.setStaffCode);
    await user.type(field(en.newStaffCode), 'open sesame 42');
    await user.click(button(en.setStaffCode));
    expect(await screen.findByText(en.staffCodeSaved)).toBeTruthy();
    expect(field(en.newStaffCode).value).toBe('');
    expect(screen.getByText(en.staffCodeSet)).toBeTruthy();
    expect(server.sent(`PUT ${BASE}/pc-settings/staff-code`)[0]!.body).toEqual({
      version: 1,
      staffCode: 'open sesame 42',
    });
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain('sesame');
  });

  it('keeps the staff code out of every query and mutation cache', async () => {
    const mounted = vi.spyOn(QueryClient.prototype, 'mount');
    const { user } = open('/pcs/settings');
    await findButton(en.setStaffCode);
    expect(field(en.newStaffCode).type).toBe('text');
    expect(field(en.newStaffCode).dataset.masked).toBe('true');
    await user.type(field(en.newStaffCode), 'open sesame 42');
    await user.click(button(en.setStaffCode));
    expect(await screen.findByText(en.staffCodeSaved)).toBeTruthy();
    const clients = mounted.mock.contexts as QueryClient[];
    const cached = clients.flatMap((client) => [
      ...client
        .getQueryCache()
        .getAll()
        .map((query) => [query.queryKey, query.state]),
      ...client
        .getMutationCache()
        .getAll()
        .map((mutation) => mutation.state),
    ]);
    expect(cached.length).toBeGreaterThan(0);
    expect(JSON.stringify(cached)).not.toContain('sesame');
    mounted.mockRestore();
  });

  it.each([
    ['a weak code', problem(400, 'validation_failed', 'password_too_weak'), en.staffCodeWeak],
    ['a lost connection', 'offline' as const, resources.en.operators.outcomeUnknown],
    ['someone else', problem(409, 'stale_version'), en.staffCodeStale],
  ])('does not keep the staff code after %s', async (_name, answer, shown) => {
    const { server, user } = open('/pcs/settings');
    await findButton(en.setStaffCode);
    server.answers.set(`PUT ${BASE}/pc-settings/staff-code`, [answer]);
    await user.type(field(en.newStaffCode), '12345678');
    await user.click(button(en.setStaffCode));
    expect(await screen.findByText(shown)).toBeTruthy();
    expect(field(en.newStaffCode).value).toBe('');
  });

  it('is read only without devices.manage', async () => {
    open('/pcs/settings', grants('hosts.view', 'hosts.manage'));
    expect(await screen.findByText(en.staffCodeNotSet)).toBeTruthy();
    expect(screen.queryByLabelText(en.newStaffCode)).toBeNull();
    noButton(en.save);
  });

  it('says so when the operator may not see the branch', async () => {
    open('/pcs/settings', []);
    expect(await screen.findByText(common.noPermission)).toBeTruthy();
  });
});
