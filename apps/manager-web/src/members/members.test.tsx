// The member screens against a stand-in server, through the real api-client.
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

type Member = components['schemas']['Customer'];
type Grant = components['schemas']['PermissionGrant'];

const { members: en, common, errors, operators } = resources.en;

const everything: Grant[] = PERMISSION_KEYS.map((permission) => ({
  permission,
  allBranches: true,
}));
const inManila: Grant[] = ['customers.view', 'customers.manage'].map((permission) => ({
  permission,
  allBranches: false,
  branchIds: ['mnl'],
}));

interface Call {
  key: string;
  url: string;
  body?: Record<string, unknown>;
  headers: Record<string, string>;
}
type Answer = { status: number; body?: unknown; retryAfter?: string } | 'offline';

const problem = (status: number, code: string, retryAfter?: string): Answer => ({
  status,
  body: { type: 'about:blank', title: code, status, code },
  ...(retryAfter === undefined ? {} : { retryAfter }),
});

const branch = (id: string, name: string) => ({
  id,
  code: id,
  name,
  status: 'active',
  version: 1,
});

function fakeServer(permissions: Grant[] = everything, member: Partial<Member> = {}) {
  const record: Member = {
    id: 'mia',
    kind: 'member',
    username: 'mia',
    displayName: 'Mia',
    status: 'active',
    mustChangePassword: false,
    consentAt: '2026-01-02T03:04:05Z',
    homeBranchId: 'mnl',
    createdAt: '2026-01-02T03:04:05Z',
    version: 1,
    ...member,
  };
  const branches = [branch('mnl', 'Manila'), branch('ceb', 'Cebu')];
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
    branches,
    permissions,
  };
  const server = {
    record,
    calls: [] as Call[],
    answers: new Map<string, Answer[]>(),
    sent: (key: string) => server.calls.filter((call) => call.key === key),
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
    if (key === 'GET /customers') return page([server.record]);
    if (key === 'GET /branches') return page(branches);
    if (key === 'GET /customers/mia') return { status: 200, body: server.record };
    if (key === 'POST /customers') {
      server.record = { ...server.record, username: String(body?.username) };
      return { status: 201, body: server.record };
    }
    if (key === 'POST /customers/mia/disable') {
      server.record = { ...server.record, status: 'disabled', version: 2 };
      return { status: 200, body: server.record };
    }
    if (key === 'POST /customers/mia/reset-password' || key === 'PATCH /customers/mia') {
      server.record = { ...server.record, ...(body?.displayName ? body : {}), version: 2 };
      return { status: 200, body: server.record };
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
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'retry-after' ? (answer.retryAfter ?? null) : null,
      },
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
  return { router, user: userEvent.setup() };
}

const button = (name: string) => screen.findByRole('button', { name });
const input = (label: string) => screen.findByLabelText(label, { selector: 'input' });
const text = (value: string) => screen.findByText(value);
const dialog = () => within(screen.getByRole('dialog'));

async function violations() {
  const result = await axe.run(document, { rules: { 'color-contrast': { enabled: false } } });
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((node) => node.html).join(' | ')}`);
}

async function fillNewMember(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await input(en.displayName), 'Cora');
  await user.type(await input(en.username), 'cora');
  await user.type(await input(en.temporaryPassword), 'fake-pw-1');
}

describe('member list', () => {
  it('lists members and sends the search and status filter', async () => {
    const server = fakeServer();
    const { user } = open(server, '/members');
    expect(await screen.findByRole('link', { name: /Mia/ })).toBeTruthy();
    await user.type(await input(common.search), 'mi{Enter}');
    await user.selectOptions(screen.getByLabelText(common.status), 'disabled');
    await waitFor(() =>
      expect(server.sent('GET /customers').at(-1)?.url).toContain('status=disabled&q=mi'),
    );
    expect(await violations()).toEqual([]);
  });

  it('says so when nothing matches, and offers a retry when the server is unreachable', async () => {
    const server = fakeServer();
    server.answers.set('GET /customers', [
      { status: 200, body: { items: [], page: {} } },
      // The first try and the three the query client makes by itself.
      'offline',
      'offline',
      'offline',
      'offline',
    ]);
    const { user } = open(server, '/members');
    expect(await text(common.empty)).toBeTruthy();
    await user.type(await input(common.search), 'zz{Enter}');
    expect(await screen.findByText(errors.network, {}, { timeout: 10_000 })).toBeTruthy();
    await user.click(await button(common.retry));
    expect(await screen.findByRole('link', { name: /Mia/ })).toBeTruthy();
  }, 20_000);

  it('asks for nothing without customers.view', async () => {
    const server = fakeServer([]);
    open(server, '/members');
    expect(await text(common.noPermission)).toBeTruthy();
    expect(server.sent('GET /customers')).toEqual([]);
  });

  it('hides what needs customers.manage', async () => {
    const view: Grant[] = [{ permission: 'customers.view', allBranches: true }];
    open(fakeServer(view), '/members/mia');
    expect(await screen.findByRole('heading', { level: 1, name: 'Mia' })).toBeTruthy();
    for (const name of [en.disable, en.resetPassword, en.saveName]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });
});

it('offers no way to add when manage is only held in an archived branch', async () => {
  const gone: Grant[] = ['customers.view', 'customers.manage'].map((permission) => ({
    permission,
    allBranches: false,
    branchIds: ['old'],
  }));
  open(fakeServer(gone), '/members');
  expect(await screen.findByRole('link', { name: /Mia/ })).toBeTruthy();
  expect(screen.queryByRole('link', { name: en.add })).toBeNull();
});

describe('creating a member', () => {
  it('needs the consent tick and offers only branches the operator may add to', async () => {
    const server = fakeServer(inManila);
    const { user, router } = open(server, '/members/new');
    await fillNewMember(user);
    const select = screen.getByLabelText(en.homeBranch, { selector: 'select' });
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Manila']);
    const password = await input(en.temporaryPassword);
    expect(password.getAttribute('type')).toBe('password');
    expect(password.getAttribute('autocomplete')).toBe('new-password');
    expect((await input(en.username)).getAttribute('autocomplete')).toBe('off');

    await user.click(await button(common.create));
    const consent = screen.getByRole('checkbox', { name: en.consent });
    expect(consent.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(consent);
    expect(server.sent('POST /customers')).toEqual([]);
    expect(await violations()).toEqual([]);

    await user.click(consent);
    await user.click(await button(common.create));
    expect(await text(en.created)).toBeTruthy();
    expect(router.state.location.pathname).toBe('/members/mia');
    const [call] = server.sent('POST /customers');
    expect(call?.body).toEqual({
      displayName: 'Cora',
      username: 'cora',
      temporaryPassword: 'fake-pw-1',
      homeBranchId: 'mnl',
      consent: true,
    });
    expect(call?.headers['Idempotency-Key']).toBeTruthy();
  });

  it('keeps what was typed for username_taken and 429', async () => {
    const server = fakeServer(inManila);
    server.answers.set('POST /customers', [
      problem(409, 'username_taken'),
      problem(429, 'rate_limited', '5'),
    ]);
    const { user } = open(server, '/members/new');
    await fillNewMember(user);
    await user.click(screen.getByRole('checkbox', { name: en.consent }));
    await user.click(await button(common.create));
    await waitFor(async () =>
      expect((await input(en.username)).getAttribute('aria-invalid')).toBe('true'),
    );
    expect(screen.getAllByText(errors.problem.username_taken).length).toBeGreaterThan(0);
    await user.click(await button(common.create));
    expect(await text(errors.rateLimitedSeconds.replace('{{seconds}}', '5'))).toBeTruthy();
    expect((await input(en.temporaryPassword)).getAttribute('value')).toBe('fake-pw-1');
  });
});

describe('one member', () => {
  it('says a reset signs the member out, and names whose password it is', async () => {
    const server = fakeServer();
    const { user } = open(server, '/members/mia');
    await user.click(await button(en.resetPassword));
    expect(dialog().getByText(en.resetPasswordConfirm.replace('{{name}}', 'Mia'))).toBeTruthy();
    const account = screen.getByRole('dialog').querySelector('input[autocomplete=username]');
    expect(account?.getAttribute('value')).toBe('mia');
    const password = await input(en.temporaryPassword);
    expect(password.getAttribute('autocomplete')).toBe('new-password');
    await user.type(password, 'fake-pw-2');
    await user.click(dialog().getByRole('button', { name: en.resetPassword }));
    expect(await text(en.passwordReset)).toBeTruthy();
    const [call] = server.sent('POST /customers/mia/reset-password');
    expect(call?.body).toEqual({ version: 1, temporaryPassword: 'fake-pw-2' });
    expect(call?.headers['Idempotency-Key']).toBeTruthy();
  });

  it('does not claim to have signed out a disabled member', async () => {
    const server = fakeServer(everything, { status: 'disabled' });
    const { user } = open(server, '/members/mia');
    await user.click(await button(en.resetPassword));
    await user.type(await input(en.temporaryPassword), 'fake-pw-3');
    await user.click(dialog().getByRole('button', { name: en.resetPassword }));
    expect(await text(en.passwordResetDisabled)).toBeTruthy();
    expect(screen.queryByText(en.passwordReset)).toBeNull();
  });

  it('does not call the home branch another one while the branches are loading', async () => {
    const server = fakeServer(everything, { homeBranchId: 'far' });
    const inner = server.fetch;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    server.fetch = async (url, init) => {
      if (url.includes('/branches')) await held;
      return inner(url, init);
    };
    open(server, '/members/mia');
    expect(await text(common.loading)).toBeTruthy();
    expect(screen.queryByText(en.otherBranch)).toBeNull();
    release();
    expect(await text(en.otherBranch)).toBeTruthy();
  });

  it('disables once, however often the button is pressed', async () => {
    const server = fakeServer();
    const { user } = open(server, '/members/mia');
    await user.click(await button(en.disable));
    await user.type(await input(common.reason), 'Asked to');
    await user.dblClick(dialog().getByRole('button', { name: en.disable }));
    expect(await text(en.disabledDone)).toBeTruthy();
    expect(await button(en.enable)).toBeTruthy();
    expect(server.sent('POST /customers/mia/disable')).toHaveLength(1);
  });

  it.each([
    ['active', 'disabled', 'member_disabled', 'disable'],
    ['disabled', 'active', 'member_not_disabled', 'enable'],
  ] as const)('reloads a %s member that is already %s', async (from, to, code, action) => {
    const server = fakeServer(everything, { status: from });
    server.answers.set(`POST /customers/mia/${action}`, [problem(409, code)]);
    const { user } = open(server, '/members/mia');
    await user.click(await button(en[action]));
    server.record = { ...server.record, status: to, version: 2 };
    await user.type(await input(common.reason), 'Asked to');
    await user.click(dialog().getByRole('button', { name: en[action] }));
    await waitFor(() => expect(server.sent('GET /customers/mia')).toHaveLength(2));
    expect(await dialog().findByText(errors.problem[code])).toBeTruthy();
    expect(dialog().getByRole('button', { name: en[action] }).getAttribute('aria-disabled')).toBe(
      'true',
    );
  });

  it('on stale_version keeps the typed name until the record is reloaded', async () => {
    const server = fakeServer();
    server.answers.set('PATCH /customers/mia', [problem(409, 'stale_version')]);
    const { user } = open(server, '/members/mia');
    const name = await input(en.displayName);
    await user.clear(name);
    await user.type(name, 'Mia Cruz');
    await user.click(await button(en.saveName));
    expect(await text(common.staleTitle)).toBeTruthy();
    server.record = { ...server.record, version: 5 };
    await user.click(await button(common.reload));
    await waitFor(() => expect(screen.queryByText(common.staleTitle)).toBeNull());
    await user.click(await button(en.saveName));
    expect(await text(en.renamed)).toBeTruthy();
    expect(server.sent('PATCH /customers/mia')[1]?.body).toEqual({
      version: 5,
      displayName: 'Mia Cruz',
    });
  });

  it('offers no changes to a guest', async () => {
    open(fakeServer(everything, { kind: 'guest' }), '/members/mia');
    expect(await screen.findByRole('heading', { level: 1, name: 'Mia' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: en.resetPassword })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: operators.showPassword })).toBeNull();
  });
});
