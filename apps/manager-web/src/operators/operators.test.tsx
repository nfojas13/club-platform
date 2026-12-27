// The operator screens against a stand-in server, through the real api-client.
import type { FetchLike } from '@club/api-client';
import { PERMISSION_KEYS, resources, type components } from '@club/ui-shared';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { createMemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { App } from '../app/App';
import { routes } from '../app/routes';
import { createWebClient } from '../auth/client';
import { AuthStore } from '../auth/store';

type Operator = components['schemas']['Operator'];
type Grant = components['schemas']['PermissionGrant'];

const { operators: en, common, errors } = resources.en;

const everything: Grant[] = PERMISSION_KEYS.map((permission) => ({
  permission,
  allBranches: true,
}));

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

function fakeServer(permissions: Grant[] = everything) {
  const record: Operator = {
    id: 'ben',
    username: 'ben',
    displayName: 'Ben',
    status: 'active',
    mustChangePassword: false,
    assignments: [{ id: 'a1', permissionSetId: 'cashier', branchId: 'mnl' }],
    version: 1,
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
    branches: [],
    permissions,
  };
  const server = {
    record,
    calls: [] as Call[],
    answers: new Map<string, Answer[]>(),
    sent: (key: string) => server.calls.filter((call) => call.key === key),
  };
  const page = (items: unknown[]) => ({ status: 200, body: { items, page: {} } });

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
    if (key === 'GET /operators') return page([server.record]);
    if (key === 'GET /operators/ben') return { status: 200, body: server.record };
    if (key === 'GET /operators/ana') {
      return { status: 200, body: { ...server.record, id: 'ana', username: 'ana' } };
    }
    if (key === 'GET /permission-sets') {
      return page([
        { id: 'cashier', name: 'Cashier', permissions: ['branches.view'], version: 1 },
        { id: 'owner', name: 'Owner', systemKey: 'owner', permissions: [], version: 1 },
      ]);
    }
    if (key === 'GET /branches') {
      return page([{ id: 'mnl', code: 'MNL', name: 'Manila', status: 'active', version: 1 }]);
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
  return Object.assign(server, { fetch });
}

function open(server: ReturnType<typeof fakeServer>, path: string) {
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

const button = (name: string) => screen.findByRole('button', { name });
const input = (label: string) => screen.findByLabelText(label, { selector: 'input' });
const text = (value: string) => screen.findByText(value);

/** Every access save is confirmed. */
async function saveAccess(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await button(en.saveAccess));
  await user.click(await button(common.confirm));
}
async function addAccess(user: ReturnType<typeof userEvent.setup>, set: string, branch = '') {
  await user.selectOptions(await screen.findByLabelText(en.permissionSet), set);
  await user.selectOptions(screen.getByLabelText(en.branch, { selector: 'select' }), branch);
  await user.click(await button(en.addAssignment));
}
const assignmentsSent = (server: ReturnType<typeof fakeServer>, index: number) =>
  server.sent('PUT /operators/ben/assignments')[index]?.body;

async function violations() {
  const result = await axe.run(document, { rules: { 'color-contrast': { enabled: false } } });
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((node) => node.html).join(' | ')}`);
}

describe('operator list', () => {
  it('lists operators and sends the search and status filter', async () => {
    const server = fakeServer();
    const { user } = open(server, '/operators');
    expect(await screen.findByRole('link', { name: /Ben/ })).toBeTruthy();
    await user.type(await input(common.search), 'be{Enter}');
    await user.selectOptions(screen.getByLabelText(common.status), 'disabled');
    await waitFor(() =>
      expect(server.sent('GET /operators').at(-1)?.url).toContain('status=disabled&q=be'),
    );
    expect(await violations()).toEqual([]);
  });

  it('hides what needs operators.manage', async () => {
    const view: Grant[] = [{ permission: 'operators.view', allBranches: true }];
    open(fakeServer(view), '/operators/ben');
    expect(await screen.findByRole('heading', { level: 1, name: 'Ben' })).toBeTruthy();
    expect(await text('Cashier')).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: new RegExp(en.disable) })).toEqual([]);
    expect(screen.queryByRole('button', { name: en.resetPassword })).toBeNull();
    expect(screen.queryByRole('button', { name: en.signOutDevices })).toBeNull();
    expect(screen.queryByLabelText(en.permissionSet)).toBeNull();
  });

  it('asks for nothing without operators.view', async () => {
    const server = fakeServer([]);
    open(server, '/operators/ben');
    expect(await text(common.noPermission)).toBeTruthy();
    expect(server.sent('GET /operators/ben')).toEqual([]);
  });

  it('does not offer to change your own access or status', async () => {
    open(fakeServer(), '/operators/ana');
    expect(await text(en.selfNotice)).toBeTruthy();
    expect(screen.queryByRole('button', { name: en.disable })).toBeNull();
    expect(screen.queryByRole('button', { name: en.resetPassword })).toBeNull();
    expect(screen.queryByLabelText(en.permissionSet)).toBeNull();
  });
});

describe('creating', () => {
  it('repeats the key only for the same input and keeps the password out of sight', async () => {
    const server = fakeServer();
    const lost: Answer[] = ['offline', 'offline', 'offline'];
    server.answers.set('POST /operators', [...lost, problem(409, 'username_taken')]);
    const { user, router } = open(server, '/operators/new');
    await user.type(await input(en.displayName), 'Cora');
    await user.type(await input(en.username), 'cora');
    await user.type(await input(en.temporaryPassword), 'temporary-pass-1');
    await user.click(await button(common.create));
    expect(await screen.findByText(en.retrySafe, {}, { timeout: 4000 })).toBeTruthy();
    await user.click(await button(common.create));
    expect(await screen.findAllByText(errors.problem.username_taken)).toBeTruthy();
    await user.type(await input(en.username), '2');
    server.answers.set('POST /operators', [{ status: 201, body: { ...server.record, id: 'ben' } }]);
    await user.click(await button(common.create));
    expect(await text(en.created)).toBeTruthy();
    const keys = server.sent('POST /operators').map((call) => call.headers['Idempotency-Key']);
    expect(new Set(keys.slice(0, 4)).size).toBe(1);
    expect(keys[4]).not.toBe(keys[0]);
    expect(router.state.location.pathname).toBe('/operators/ben');
    expect(JSON.stringify(router.state.location)).not.toContain('temporary-pass-1');
    expect(document.body.innerHTML).not.toContain('temporary-pass-1');
  });
});

describe('a stale record', () => {
  it('keeps the typed name, shows the current one and sends the new version', async () => {
    const server = fakeServer();
    server.answers.set('PATCH /operators/ben', [problem(409, 'stale_version')]);
    const { user } = open(server, '/operators/ben');
    const name = await input(en.displayName);
    await user.clear(name);
    await user.type(name, 'Benjie');
    await user.click(await button(en.saveName));
    expect(await text(common.staleTitle)).toBeTruthy();
    await user.click(await button(en.saveName));
    expect(server.sent('PATCH /operators/ben')).toHaveLength(1);
    server.record = { ...server.record, displayName: 'Benedict', version: 2 };
    await user.click(await button(common.reload));
    expect(await text(en.currentName.replace('{{name}}', 'Benedict'))).toBeTruthy();
    expect(name).toHaveProperty('value', 'Benjie');
    await user.click(await button(en.saveName));
    await waitFor(() => expect(server.sent('PATCH /operators/ben')).toHaveLength(2));
    expect(server.sent('PATCH /operators/ben')[1]?.body).toEqual({
      version: 2,
      displayName: 'Benjie',
    });
  });

  it('keeps the edited access list and shows the saved one before saving again', async () => {
    const server = fakeServer();
    server.answers.set('PUT /operators/ben/assignments', [problem(409, 'stale_version')]);
    const { user } = open(server, '/operators/ben');
    await addAccess(user, 'owner');
    await saveAccess(user);
    expect(await text(common.staleTitle)).toBeTruthy();
    server.record = { ...server.record, assignments: [], version: 2 };
    await user.click(await button(common.reload));
    expect(await text(en.currentAccess)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Remove access: Owner/ })).toBeTruthy();
    await saveAccess(user);
    await waitFor(() => expect(server.sent('PUT /operators/ben/assignments')).toHaveLength(2));
    expect(server.sent('PUT /operators/ben/assignments')[1]?.body).toEqual({
      version: 2,
      // The other person removed Cashier: it stays removed.
      assignments: [{ permissionSetId: 'owner' }],
    });
  });

  it('keeps the typed reason in the confirmation', async () => {
    const server = fakeServer();
    server.answers.set('POST /operators/ben/disable', [problem(409, 'stale_version')]);
    const { user } = open(server, '/operators/ben');
    await user.click(await button(en.disable));
    const dialog = within(await screen.findByRole('dialog'));
    await user.type(dialog.getByLabelText(common.reason), 'left the club');
    await user.click(dialog.getByRole('button', { name: en.disable }));
    expect(await dialog.findByText(common.staleTitle)).toBeTruthy();
    server.record = { ...server.record, version: 2 };
    await user.click(dialog.getByRole('button', { name: common.reload }));
    await dialog.findByText(en.currentStatus.replace('{{status}}', en.active));
    expect(dialog.getByLabelText(common.reason)).toHaveProperty('value', 'left the club');
    server.answers.set('POST /operators/ben/disable', [
      { status: 200, body: { ...server.record, status: 'disabled', version: 3 } },
    ]);
    await user.click(dialog.getByRole('button', { name: en.disable }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(server.sent('POST /operators/ben/disable')[1]?.body).toMatchObject({ version: 2 });
  });
});

describe('confirmations and refusals', () => {
  it('lists a removal in the confirmation, and translates a 403', async () => {
    const server = fakeServer();
    server.answers.set('PUT /operators/ben/assignments', [problem(403, 'cannot_grant_permission')]);
    const { user } = open(server, '/operators/ben');
    await user.click(await screen.findByRole('button', { name: /Remove access: Cashier/ }));
    await user.click(await button(en.saveAccess));
    expect(server.sent('PUT /operators/ben/assignments')).toEqual([]);
    expect(await violations()).toEqual([]);
    await user.click(await button(common.confirm));
    expect(await text(errors.problem.cannot_grant_permission)).toBeTruthy();
  });

  it('gives focus back to the button that opened a confirmation', async () => {
    const { user } = open(fakeServer(), '/operators/ben');
    const opener = await button(en.disable);
    await user.click(opener);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it('is in Filipino, without accessibility violations', async () => {
    localStorage.setItem('club.language', 'fil');
    open(fakeServer(), '/operators/ben');
    expect(await button(resources.fil.operators.saveAccess)).toBeTruthy();
    expect(await violations()).toEqual([]);
  });

  it('signs out devices only after a confirmation', async () => {
    const server = fakeServer();
    server.answers.set('DELETE /operators/ben/sessions', [{ status: 204 }]);
    const { user } = open(server, '/operators/ben');
    await user.click(await button(en.signOutDevices));
    expect(server.sent('DELETE /operators/ben/sessions')).toEqual([]);
    const dialog = within(await screen.findByRole('dialog'));
    await user.click(dialog.getByRole('button', { name: en.signOutDevices }));
    expect(await text(en.signedOutDone)).toBeTruthy();
  });
});

describe('access edits are what was asked for', () => {
  const owner = { id: 'a2', permissionSetId: 'owner' };

  async function reloadAfterBackgroundChange(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await button(common.reload));
    await text(en.currentAccess);
  }

  it('after a 409 keeps what someone else added and does not restore what they removed', async () => {
    const server = fakeServer();
    server.answers.set('PUT /operators/ben/assignments', [problem(409, 'stale_version')]);
    const { user } = open(server, '/operators/ben');
    await addAccess(user, 'cashier');
    await saveAccess(user);
    await text(common.staleTitle);
    server.record = { ...server.record, assignments: [owner], version: 2 };
    await reloadAfterBackgroundChange(user);
    await saveAccess(user);
    await waitFor(() => expect(server.sent('PUT /operators/ben/assignments')).toHaveLength(2));
    expect(assignmentsSent(server, 1)).toEqual({
      version: 2,
      assignments: [{ permissionSetId: 'owner' }, { permissionSetId: 'cashier' }],
    });
  });

  it('forgets edits that the server already has, after a lost answer', async () => {
    const server = fakeServer();
    server.answers.set('PUT /operators/ben/assignments', ['offline']);
    const { user } = open(server, '/operators/ben');
    await addAccess(user, 'owner');
    server.record = { ...server.record, assignments: [...server.record.assignments, owner] };
    await saveAccess(user);
    await text(en.outcomeUnknown);
    await waitFor(() => expect(screen.queryByText(en.unsaved)).toBeNull());
    expect(screen.queryByRole('button', { name: en.discard })).toBeNull();
  });

  it('lists additions and removals before anything is sent', async () => {
    const server = fakeServer();
    const { user } = open(server, '/operators/ben');
    await user.click(await screen.findByRole('button', { name: /Remove access: Cashier/ }));
    await addAccess(user, 'cashier');
    await user.click(await button(en.saveAccess));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('Ben (ben)')).toBeTruthy();
    const [added, removed] = dialog.getAllByRole('listitem');
    expect(added?.textContent).toContain(en.allBranches);
    expect(removed?.textContent).toContain('Manila');
    expect(server.sent('PUT /operators/ben/assignments')).toEqual([]);
  });

  it('adds nothing until a branch is chosen, and asks again for the next', async () => {
    const { user } = open(fakeServer(), '/operators/ben');
    await user.selectOptions(await screen.findByLabelText(en.permissionSet), 'cashier');
    const add = await button(en.addAssignment);
    expect(add.getAttribute('aria-disabled')).toBe('true');
    await user.click(add);
    expect(screen.queryByText(en.unsaved)).toBeNull();
    const branch = screen.getByLabelText<HTMLSelectElement>(en.branch, { selector: 'select' });
    await user.selectOptions(branch, '');
    await user.click(add);
    expect(screen.getByText(en.unsaved)).toBeTruthy();
    expect(branch.selectedOptions[0]?.textContent).toBe(en.chooseBranch);
  });

  it('does not bring a confirmation back after the list changed under it', async () => {
    const server = fakeServer();
    const { user } = open(server, '/operators/ben');
    await addAccess(user, 'cashier');
    await user.click(await button(en.saveAccess));
    server.record = { ...server.record, assignments: [owner], version: 2 };
    window.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await reloadAfterBackgroundChange(user);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('what the server says the caller may do', () => {
  const none = {
    rename: false,
    reset: false,
    changeStatus: false,
    replaceAssignments: false,
    revokeSessions: false,
    unlockLogin: false,
  };

  it('offers nothing the server says it refuses', async () => {
    const server = fakeServer();
    server.record.callerAccess = none;
    open(server, '/operators/ben');
    expect(await text('Cashier')).toBeTruthy();
    for (const name of [en.disable, en.resetPassword, en.signOutDevices, en.saveName]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByLabelText(en.permissionSet)).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
  });

  it('offers exactly the flags that are true', async () => {
    const server = fakeServer();
    server.record.callerAccess = { ...none, reset: true };
    open(server, '/operators/ben');
    expect(await button(en.resetPassword)).toBeTruthy();
    for (const name of [en.disable, en.signOutDevices, en.saveName]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByLabelText(en.permissionSet)).toBeNull();
  });

  it('offers only sets and branches that may be given, and removes only those', async () => {
    const server = fakeServer();
    server.answers.set('GET /permission-sets', [
      {
        status: 200,
        body: {
          page: {},
          items: [
            {
              id: 'cashier',
              name: 'Cashier',
              permissions: ['branches.view'],
              version: 1,
              callerAccess: { grantAllBranches: false, grantBranchIds: ['mnl'] },
            },
            {
              id: 'owner',
              name: 'Owner',
              systemKey: 'owner',
              permissions: [],
              version: 1,
              callerAccess: { grantAllBranches: false, grantBranchIds: [] },
            },
          ],
        },
      },
    ]);
    server.record.assignments = [
      { id: 'a1', permissionSetId: 'cashier', branchId: 'mnl' },
      { id: 'a2', permissionSetId: 'owner' },
    ];
    const { user } = open(server, '/operators/ben');
    const sets = await screen.findByLabelText(en.permissionSet);
    expect([...sets.querySelectorAll('option')].map((o) => o.value)).toEqual(['', 'cashier']);
    await user.selectOptions(sets, 'cashier');
    const branches = screen.getByLabelText(en.branch, { selector: 'select' });
    expect([...branches.querySelectorAll('option')].map((o) => o.value)).toEqual(['choose', 'mnl']);
    expect(screen.getAllByRole('button', { name: /Remove/ })).toHaveLength(1);
  });
});

describe('an expired temporary password', () => {
  it.each([
    [true, '2999-01-01T00:00:00Z', en.resetNeeded],
    [false, '2000-01-01T00:00:00Z', undefined],
    [undefined, '2000-01-01T00:00:00Z', undefined],
  ])('is what the server says (%s), not the device clock', async (expired, by, message) => {
    const server = fakeServer();
    server.record.mustChangeBy = by;
    if (expired !== undefined) server.record.mustChangeExpired = expired;
    open(server, '/operators/ben');
    expect(await screen.findByRole('heading', { level: 1, name: 'Ben' })).toBeTruthy();
    const until = new RegExp(en.temporaryUntil.split('{{')[0]!);
    if (message) expect(screen.getByText(message)).toBeTruthy();
    else {
      expect(screen.getByText(until)).toBeTruthy();
      expect(screen.queryByText(en.resetNeeded)).toBeNull();
    }
  });
});
