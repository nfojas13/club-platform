// The organization and branch screens against a stand-in server, through the real api-client.
import type { FetchLike } from '@club/api-client';
import { PERMISSION_KEYS, resources, type components } from '@club/ui-shared';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { createMemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../app/App';
import { routes } from '../app/routes';
import { createWebClient } from '../auth/client';
import { AuthStore } from '../auth/store';

type Branch = components['schemas']['Branch'];
type Grant = components['schemas']['PermissionGrant'];

const { organization: en, common, errors, operators, shell } = resources.en;

const everywhere = (keys: readonly string[]): Grant[] =>
  keys.map((permission) => ({ permission, allBranches: true }));
const everything = everywhere(PERMISSION_KEYS);

interface Call {
  key: string;
  body?: Record<string, unknown>;
  headers: Record<string, string>;
}
type Answer = { status: number; body?: unknown } | 'offline';

const problem = (status: number, code: string, errorList?: object[]): Answer => ({
  status,
  body: {
    type: 'about:blank',
    title: code,
    status,
    code,
    ...(errorList ? { errors: errorList } : {}),
  },
});

const ZONES = ['Asia/Kolkata', 'Asia/Manila', 'Asia/Tokyo', 'UTC'];

function fakeServer(permissions: Grant[] = everything) {
  const server = {
    organization: {
      id: 'org',
      name: 'Club',
      currency: 'PHP',
      timeZone: 'Asia/Manila',
      defaultLocale: 'en-PH',
      version: 1,
    },
    branches: [
      { id: 'mnl', code: 'MNL', name: 'Manila', status: 'active', version: 1 },
      { id: 'ceb', code: 'CEB', name: 'Cebu', status: 'active', version: 1 },
    ] as Branch[],
    calls: [] as Call[],
    /** Answers held back until released. */
    held: new Map<string, Promise<void>>(),
    answers: new Map<string, Answer[]>(),
    sent: (key: string) => server.calls.filter((call) => call.key === key),
  };

  let signedIn = { id: 'ana', username: 'ana', displayName: 'Ana' };
  function profile() {
    const { name, currency, timeZone, defaultLocale } = server.organization;
    return {
      ...signedIn,
      mustChangePassword: false,
      sessionId: signedIn.id,
      organization: { name, currency, timeZone, defaultLocale },
      branches: server.branches,
      permissions,
    };
  }

  function handle({ key, body }: Call): Answer {
    if (key === 'POST /auth/logout') return { status: 204 };
    if (key === 'POST /auth/login') {
      signedIn = { id: 'bea', username: 'bea', displayName: 'Bea' };
      const token = `h.${btoa(JSON.stringify({ sid: 's2' }))}.s`;
      return {
        status: 200,
        body: {
          accessToken: token,
          accessTokenExpiresAt: '2030-01-01T00:00:00Z',
          operator: profile(),
        },
      };
    }
    const queued = server.answers.get(key)?.shift();
    if (queued) return queued;
    if (key === 'POST /auth/refresh') {
      const token = `h.${btoa(JSON.stringify({ sid: 's' }))}.s`;
      return {
        status: 200,
        body: { accessToken: token, accessTokenExpiresAt: '2030-01-01T00:00:00Z' },
      };
    }
    if (key === 'GET /auth/me') return { status: 200, body: profile() };
    if (key === 'GET /organization') return { status: 200, body: server.organization };
    if (key === 'GET /time-zones') return { status: 200, body: { timeZones: ZONES } };
    if (key === 'PATCH /organization') {
      server.organization = {
        ...server.organization,
        ...body,
        version: server.organization.version + 1,
      };
      return { status: 200, body: server.organization };
    }
    if (key === 'GET /branches') {
      return { status: 200, body: { items: server.branches, page: {} } };
    }
    if (key === 'POST /branches') {
      const created = { id: 'dvo', status: 'active', version: 1, ...body } as Branch;
      server.branches = [...server.branches, created];
      return { status: 201, body: created };
    }
    const [, , id, action] = key.split('/');
    const branch = server.branches.find((other) => other.id === id);
    if (!branch) return problem(404, 'not_found');
    const next: Branch = {
      ...branch,
      ...(action === 'archive' ? { status: 'archived' as const } : { name: body?.name as string }),
      version: branch.version + 1,
    };
    server.branches = server.branches.map((other) => (other.id === id ? next : other));
    return { status: 200, body: next };
  }

  const fetch: FetchLike = async (url, init) => {
    const call: Call = {
      key: `${init.method} ${url.replace('/api/v1', '').split('?')[0]}`,
      headers: init.headers,
      ...(init.body === undefined ? {} : { body: JSON.parse(init.body) as Call['body'] }),
    };
    server.calls.push(call);
    const answer = handle(call);
    await server.held.get(call.key);
    if (answer === 'offline') throw new TypeError('offline');
    return {
      status: answer.status,
      headers: { get: () => null },
      text: () => Promise.resolve(answer.body === undefined ? '' : JSON.stringify(answer.body)),
    };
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
const input = (name: string) => screen.findByLabelText(name, { selector: 'input' });
const zone = () => screen.findByLabelText(en.timeZone, { selector: 'select' });
const switcher = () => screen.getByRole('combobox', { name: shell.branchSwitcher });
const options = () => [...switcher().querySelectorAll('option')].map((o) => o.textContent);

async function violations() {
  const result = await axe.run(document, { rules: { 'color-contrast': { enabled: false } } });
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((node) => node.html).join(' | ')}`);
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('organization', () => {
  it('edits the name and sends only what changed; the currency is read-only', async () => {
    const server = fakeServer();
    const { user } = open(server, '/organization');
    const name = await input(common.name);
    expect(screen.getByText(en.currencyFixed)).toBeTruthy();
    expect(screen.queryByLabelText(en.currency)).toBeNull();
    expect(await violations()).toEqual([]);
    await user.clear(name);
    await user.type(name, 'New Club');
    await user.click(await button(en.saveChanges));
    expect(await screen.findByText(en.saved)).toBeTruthy();
    expect(server.sent('PATCH /organization')[0]?.body).toEqual({ version: 1, name: 'New Club' });
  });

  it.each([0x200d, 0xfeff])(
    'does not send or judge a stored name with U+%s when something else is saved',
    async (code) => {
      const server = fakeServer();
      server.organization.name = `Club${String.fromCodePoint(code)}`;
      const { user } = open(server, '/organization');
      const select = await zone();
      expect((await button(en.saveChanges)).getAttribute('aria-disabled')).toBe('true');
      await user.selectOptions(select, 'Asia/Tokyo');
      await user.click(await button(en.saveChanges));
      await user.click(await button(common.confirm));
      expect(await screen.findByText(en.saved)).toBeTruthy();
      expect(server.sent('PATCH /organization')[0]?.body).toEqual({
        version: 1,
        timeZone: 'Asia/Tokyo',
      });
    },
  );

  it('confirms a time zone change before sending it', async () => {
    const server = fakeServer();
    const { user } = open(server, '/organization');
    await user.selectOptions(await zone(), 'Asia/Tokyo');
    await user.click(await button(en.saveChanges));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Asia/Tokyo');
    expect(server.sent('PATCH /organization')).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: common.confirm }));
    expect(await screen.findByText(en.saved)).toBeTruthy();
    expect(server.sent('PATCH /organization')[0]?.body).toEqual({
      version: 1,
      timeZone: 'Asia/Tokyo',
    });
  });

  it('shows the refusal of a time zone on the field', async () => {
    const server = fakeServer();
    server.answers.set('PATCH /organization', [
      problem(400, 'validation_failed', [{ pointer: '/timeZone', code: 'invalid_value' }]),
    ]);
    const { user } = open(server, '/organization');
    await user.selectOptions(await zone(), 'Asia/Tokyo');
    await user.click(await button(en.saveChanges));
    await user.click(await button(common.confirm));
    expect(await screen.findByText(en.timeZoneRefused)).toBeTruthy();
    expect((await zone()).getAttribute('aria-invalid')).toBe('true');
  });

  it('offers the zones of the server, not those of the browser', async () => {
    open(fakeServer(), '/organization');
    const select = await zone();
    await waitFor(() => expect(select.querySelectorAll('option')).toHaveLength(4));
    expect([...select.querySelectorAll('option')].map((option) => option.value)).toEqual(ZONES);
  });

  it('keeps a stored zone that the server does not list', async () => {
    const server = fakeServer();
    server.organization.timeZone = 'Asia/Calcutta';
    open(server, '/organization');
    const select = (await zone()) as HTMLSelectElement;
    await waitFor(() => expect(select.querySelectorAll('option')).toHaveLength(5));
    expect(select.value).toBe('Asia/Calcutta');
  });

  it('keeps the current zone when the list cannot be loaded, and can ask again', async () => {
    const server = fakeServer();
    server.answers.set('GET /time-zones', [problem(429, 'rate_limited')]);
    const { user } = open(server, '/organization');
    const retry = await button(common.retry);
    const select = (await zone()) as HTMLSelectElement;
    expect(select.value).toBe('Asia/Manila');
    expect(select.querySelectorAll('option')).toHaveLength(1);
    await user.click(retry);
    await waitFor(() => expect(select.querySelectorAll('option')).toHaveLength(4));
    expect(server.sent('PATCH /organization')).toEqual([]);
  });

  it('keeps the typing after a 409 and does not put back what someone else changed', async () => {
    const server = fakeServer();
    server.answers.set('PATCH /organization', [problem(409, 'stale_version')]);
    const { user } = open(server, '/organization');
    const name = await input(common.name);
    await user.type(name, ' Mine');
    server.organization = { ...server.organization, timeZone: 'Asia/Tokyo', version: 2 };
    await user.click(await button(en.saveChanges));
    await user.click(await button(common.reload));
    expect((name as HTMLInputElement).value).toBe('Club Mine');
    expect(((await zone()) as HTMLSelectElement).value).toBe('Asia/Tokyo');
    await user.click(await button(en.saveChanges));
    await screen.findByText(en.saved);
    expect(server.sent('PATCH /organization')[1]?.body).toEqual({ version: 2, name: 'Club Mine' });
  });

  it('is read-only without organization.manage', async () => {
    open(fakeServer(everywhere(['organization.view'])), '/organization');
    expect(await screen.findByText('Club')).toBeTruthy();
    expect(screen.queryByRole('button', { name: en.saveChanges })).toBeNull();
    expect(screen.queryByLabelText(common.name, { selector: 'input' })).toBeNull();
  });

  it('asks for nothing without organization.view', async () => {
    const server = fakeServer([]);
    open(server, '/organization');
    expect(await screen.findByText(common.noPermission)).toBeTruthy();
    expect(server.sent('GET /organization')).toEqual([]);
  });

  it('shows a loading failure with a retry', async () => {
    const server = fakeServer();
    server.answers.set('GET /organization', ['offline', 'offline', 'offline', 'offline']);
    open(server, '/organization');
    expect(await screen.findByText(errors.network, {}, { timeout: 10_000 })).toBeTruthy();
    expect(await button(common.retry)).toBeTruthy();
  });
});

describe('branches', () => {
  it('adds a branch and the switcher shows it; a retry reuses the key', async () => {
    const server = fakeServer();
    server.answers.set('POST /branches', [problem(500, 'internal_error')]);
    const { user } = open(server, '/branches/new');
    await user.type(await input(en.branchCode), 'dvo');
    await user.type(await input(common.name), 'Davao');
    await user.click(await button(common.create));
    await screen.findByText(operators.retrySafe);
    await user.click(await button(common.create));
    expect(await screen.findByText(en.branchCreated)).toBeTruthy();
    await waitFor(() => expect(options()).toContain('Davao'));
    const [first, second] = server.sent('POST /branches');
    expect(second?.body).toEqual({ code: 'DVO', name: 'Davao' });
    expect(second?.headers['Idempotency-Key']).toBe(first?.headers['Idempotency-Key']);
  });

  it('shows a taken code on the field', async () => {
    const server = fakeServer();
    server.answers.set('POST /branches', [problem(409, 'branch_code_taken')]);
    const { user } = open(server, '/branches/new');
    await user.type(await input(en.branchCode), 'MNL');
    await user.type(await input(common.name), 'Again');
    await user.click(await button(common.create));
    await waitFor(async () =>
      expect((await input(en.branchCode)).getAttribute('aria-invalid')).toBe('true'),
    );
  });

  it('renames a branch and the switcher follows', async () => {
    const server = fakeServer();
    const { user } = open(server, '/branches/mnl');
    const name = await input(common.name);
    await user.clear(name);
    await user.type(name, 'Makati');
    await user.click(await button(en.saveName));
    await waitFor(() => expect(options()).toContain('Makati'));
  });

  it('archives the selected branch after a confirmation and moves the switcher on', async () => {
    const server = fakeServer();
    const { user } = open(server, '/branches/mnl');
    await user.click(await button(en.archive));
    const dialog = await screen.findByRole('dialog');
    expect(server.sent('POST /branches/mnl/archive')).toEqual([]);
    expect(await violations()).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: en.archive }));
    expect(await screen.findByText(en.branchArchived)).toBeTruthy();
    await waitFor(() => expect(options()).toEqual(['Cebu']));
    expect(server.sent('POST /branches/mnl/archive')[0]?.body).toEqual({ version: 1 });
    expect(screen.queryByRole('button', { name: en.archive })).toBeNull();
    expect(screen.queryByRole('button', { name: en.saveName })).toBeNull();
  });

  it('sends the reason, and says why the server refused', async () => {
    const server = fakeServer();
    server.answers.set('POST /branches/mnl/archive', [problem(409, 'branch_in_use')]);
    const { user } = open(server, '/branches/mnl');
    await user.click(await button(en.archive));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByRole('textbox'), 'Closed');
    await user.click(within(dialog).getByRole('button', { name: en.archive }));
    expect(await within(dialog).findByText(errors.problem.branch_in_use)).toBeTruthy();
    expect(server.sent('POST /branches/mnl/archive')[0]?.body).toEqual({
      version: 1,
      reason: 'Closed',
    });
  });

  it('says that a branch was already archived', async () => {
    const server = fakeServer();
    server.answers.set('POST /branches/mnl/archive', [problem(409, 'branch_already_archived')]);
    const { user } = open(server, '/branches/mnl');
    await user.click(await button(en.archive));
    const dialog = await screen.findByRole('dialog');
    server.branches[0] = { ...server.branches[0]!, status: 'archived', version: 2 };
    await user.click(within(dialog).getByRole('button', { name: en.archive }));
    expect(await within(dialog).findByText(errors.problem.branch_already_archived)).toBeTruthy();
  });

  it('lets a branch manager rename only their branch, not add or archive', async () => {
    const own: Grant[] = ['branches.view', 'branches.manage'].map((permission) => ({
      permission,
      allBranches: false,
      branchIds: ['mnl'],
    }));
    const { router } = open(fakeServer(own), '/branches/mnl');
    expect(await button(en.saveName)).toBeTruthy();
    expect(screen.queryByRole('button', { name: en.archive })).toBeNull();
    await router.navigate('/branches');
    await screen.findByRole('link', { name: /Cebu/ });
    expect(screen.queryByRole('link', { name: en.addBranch })).toBeNull();
    await router.navigate('/branches/new');
    expect(await screen.findByText(common.noPermission)).toBeTruthy();
  });
});

describe('conflicts, lost answers and another operator', () => {
  const hold = (server: ReturnType<typeof fakeServer>, key: string) => {
    let release = () => {};
    server.held.set(key, new Promise<void>((resolve) => (release = resolve)));
    return async () => {
      release();
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
    };
  };

  it('keeps the typed name after a 409 and sends the new version after a reload', async () => {
    const server = fakeServer();
    server.answers.set('PATCH /branches/mnl', [problem(409, 'stale_version')]);
    const { user } = open(server, '/branches/mnl');
    const name = await input(common.name);
    await user.clear(name);
    await user.type(name, 'Mine');
    server.branches[0] = { ...server.branches[0]!, name: 'Theirs', version: 2 };
    await user.click(await button(en.saveName));
    await user.click(await button(common.reload));
    expect((name as HTMLInputElement).value).toBe('Mine');
    await user.click(await button(en.saveName));
    await screen.findByText(en.branchRenamed);
    expect(server.sent('PATCH /branches/mnl')[1]?.body).toEqual({ version: 2, name: 'Mine' });
  });

  it('keeps the reason after a 409 on archive and sends the new version', async () => {
    const server = fakeServer();
    server.answers.set('POST /branches/mnl/archive', [problem(409, 'stale_version')]);
    const { user } = open(server, '/branches/mnl');
    await user.click(await button(en.archive));
    const dialog = await screen.findByRole('dialog');
    const reason = within(dialog).getByRole('textbox');
    await user.type(reason, 'Closed');
    server.branches[0] = { ...server.branches[0]!, version: 2 };
    await user.click(within(dialog).getByRole('button', { name: en.archive }));
    await user.click(await within(dialog).findByRole('button', { name: common.reload }));
    expect((reason as HTMLInputElement).value).toBe('Closed');
    await user.click(within(dialog).getByRole('button', { name: en.archive }));
    await screen.findByText(en.branchArchived);
    expect(server.sent('POST /branches/mnl/archive')[1]?.body).toEqual({
      version: 2,
      reason: 'Closed',
    });
  });

  it('retries a lost archive with the same key, without calling it already archived', async () => {
    const server = fakeServer();
    // Every try of api-client is lost; the server has done it.
    server.answers.set('POST /branches/mnl/archive', ['offline', 'offline', 'offline']);
    const { user } = open(server, '/branches/mnl');
    await user.click(await button(en.archive));
    const dialog = await screen.findByRole('dialog');
    server.branches[0] = { ...server.branches[0]!, status: 'archived', version: 2 };
    await user.click(within(dialog).getByRole('button', { name: en.archive }));
    await within(dialog).findByText(operators.retrySafe, {}, { timeout: 5000 });
    expect(within(dialog).queryByText(errors.problem.branch_already_archived)).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: en.archive }));
    expect(await screen.findByText(en.branchArchived)).toBeTruthy();
    const keys = server.sent('POST /branches/mnl/archive').map((c) => c.headers['Idempotency-Key']);
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(1);
  });

  it.each([
    ['a save', '/organization', 'PATCH /organization'],
    ['an archive', '/branches/mnl', 'POST /branches/mnl/archive'],
  ])('shows the next operator nothing of %s still in flight', async (_name, path, key) => {
    const server = fakeServer();
    const release = hold(server, key);
    const { user, store } = open(server, path);
    if (path === '/organization') {
      await user.type(await input(common.name), ' Mine');
      await user.click(await button(en.saveChanges));
    } else {
      await user.click(await button(en.archive));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: en.archive }));
    }
    await waitFor(() => expect(server.sent(key)).toHaveLength(1));
    await act(() => store.login({ username: 'bea', password: 'x' }));
    const profiles = server.sent('GET /auth/me').length;
    await release();
    expect(screen.queryByText(en.saved)).toBeNull();
    expect(screen.queryByText(en.branchArchived)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    // Nothing is asked again on behalf of the one who left.
    expect(server.sent('GET /auth/me')).toHaveLength(profiles);
    expect(server.sent(key)).toHaveLength(1);
  });
});

describe('web idle sign-out setting (ADR 0021)', () => {
  const withIdle = (owner: boolean) => {
    const server = fakeServer();
    Object.assign(server.organization, {
      webIdleSignOutMinutes: 30,
      callerAccess: { changeWebIdleSignOut: owner },
    });
    return server;
  };

  it('lets an Owner change it, within 5 to 1440 whole minutes', async () => {
    const server = withIdle(true);
    const { user } = open(server, '/organization');
    const minutes = await input(en.webIdleSignOut);
    expect(await violations()).toEqual([]);
    for (const [typed, problemText] of [
      ['4', errors.field.too_small],
      ['1441', errors.field.too_big],
      ['1.5', errors.field.invalid_format],
    ] as const) {
      await user.clear(minutes);
      await user.type(minutes, typed);
      await user.click(await button(en.saveChanges));
      expect(await screen.findByText(problemText)).toBeTruthy();
    }
    expect(server.sent('PATCH /organization')).toEqual([]);
    await user.clear(minutes);
    await user.type(minutes, '1440');
    await user.click(await button(en.saveChanges));
    expect(await screen.findByText(en.saved)).toBeTruthy();
    expect(server.sent('PATCH /organization')[0]?.body).toEqual({
      version: 1,
      webIdleSignOutMinutes: 1440,
    });
  });

  it('shows it read-only to others, and their save does not send it', async () => {
    const server = withIdle(false);
    const { user } = open(server, '/organization');
    const name = await input(common.name);
    expect(screen.getByText(en.webIdleSignOutOwnerOnly)).toBeTruthy();
    expect(screen.queryByLabelText(en.webIdleSignOut, { selector: 'input' })).toBeNull();
    await user.clear(name);
    await user.type(name, 'New Club');
    await user.click(await button(en.saveChanges));
    expect(await screen.findByText(en.saved)).toBeTruthy();
    expect(server.sent('PATCH /organization')[0]?.body).toEqual({ version: 1, name: 'New Club' });
  });
});
