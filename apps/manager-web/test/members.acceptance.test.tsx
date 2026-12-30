/**
 * P2-24 acceptance tests: member screens, where the browser tests cannot look (the query cache) or
 * cannot easily go (server failures). Written from the plan, the contract and ADR 0027. The real App,
 * AuthStore and api-client run; only the network is a fake server. The rest is in e2e/members.e2e.ts.
 */
import type { FetchLike } from '@club/api-client';
import { PERMISSION_KEYS, resources, type components } from '@club/ui-shared';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../src/app/App';
import { routes } from '../src/app/routes';
import { createWebClient } from '../src/auth/client';
import { AuthStore } from '../src/auth/store';

type Member = components['schemas']['Customer'];
type Grant = components['schemas']['PermissionGrant'];

const { members: en, common, errors } = resources.en;

// Obviously fake.
const SECRET = 'fake-secret-aaaa';
const OTHER_SECRET = 'fake-secret-bbbb';

const everything: Grant[] = PERMISSION_KEYS.map((permission) => ({
  permission,
  allBranches: true,
}));
const viewOnly: Grant[] = [{ permission: 'customers.view', allBranches: true }];
const manageInManila: Grant[] = [
  ...viewOnly,
  { permission: 'customers.manage', allBranches: false, branchIds: ['mnl'] },
];

type Answer = { status: number; body?: unknown } | 'offline';
interface Call {
  line: string;
  key: string | undefined;
  body: Record<string, unknown> | undefined;
}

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

// The api-client makes three attempts by itself after a lost answer or a 503, one after a 500.
const times = (count: number, answer: Answer) => Array.from({ length: count }, () => answer);
const FAILURES: [string, Answer[]][] = [
  ['a network error', times(3, 'offline')],
  ['a 500', times(1, problem(500, 'internal_error'))],
  ['a 503', times(3, problem(503, 'unavailable'))],
];

const branches = [
  { id: 'mnl', code: 'MNL', name: 'Manila', status: 'active', version: 1 },
  { id: 'ceb', code: 'CEB', name: 'Cebu', status: 'active', version: 1 },
];

function fakeServer(permissions: Grant[] = everything, over: Partial<Member> = {}) {
  let record: Member = {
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
    ...over,
  };
  const calls: Call[] = [];
  const queued = new Map<string, Answer[]>();
  const change = (next: Partial<Member>, status = 200): Answer => {
    record = { ...record, ...next, version: record.version + 1 };
    return { status, body: record };
  };

  function handle(line: string, body: Call['body']): Answer {
    const next = queued.get(line)?.shift();
    if (next) return next;
    const page = (items: unknown[]) => ({ status: 200, body: { items, page: {} } });
    switch (line) {
      case 'POST /auth/refresh':
        return {
          status: 200,
          body: {
            accessToken: `h.${btoa(JSON.stringify({ sid: 's' }))}.s`,
            accessTokenExpiresAt: '2030-01-01T00:00:00Z',
          },
        };
      case 'GET /auth/me':
        return {
          status: 200,
          body: {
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
          },
        };
      case 'GET /branches':
        return page(branches);
      case 'GET /customers':
        return page([record]);
      case 'GET /customers/mia':
        return { status: 200, body: record };
      case 'POST /customers':
        return change({ username: String(body?.username) }, 201);
      case 'POST /customers/mia/reset-password':
        return change({ mustChangePassword: true });
      case 'POST /customers/mia/disable':
        return change({ status: 'disabled' });
      case 'POST /customers/mia/enable':
        return change({ status: 'active' });
      default:
        return problem(404, 'not_found');
    }
  }

  const fetch: FetchLike = (url, init) => {
    const line = `${init.method} ${url.replace('/api/v1', '').split('?')[0]}`;
    const body =
      init.body === undefined ? undefined : (JSON.parse(init.body) as Record<string, unknown>);
    calls.push({ line, key: init.headers['Idempotency-Key'], body });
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
    sent: (line: string) => calls.filter((call) => call.line === line),
    answer: (line: string, ...answers: Answer[]) => queued.set(line, answers),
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
type Opened = ReturnType<typeof open>;

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const button = (name: string) => screen.findByRole('button', { name });
const input = (label: string) => screen.findByLabelText(label, { selector: 'input' });
const dialog = () => within(screen.getByRole('dialog'));
const confirm = (name: string) => dialog().getByRole('button', { name });
/** A double click must not count: wait until the last answer has been taken in. */
const settled = () =>
  waitFor(() => expect(screen.queryByText(common.saving)).toBeNull(), { timeout: 5000 });

/** Everything the app keeps: none of it may hold the password. */
function kept({ store, router }: Opened) {
  const { queryClient } = store.getSnapshot();
  const storage = (area: Storage) =>
    Array.from({ length: area.length }, (_, i) => area.getItem(area.key(i)!));
  return {
    queries: queryClient
      .getQueryCache()
      .getAll()
      .map((query) => ({
        key: query.queryKey,
        data: query.state.data,
        error: String(query.state.error),
      })),
    mutations: queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state),
    local: storage(localStorage),
    session: storage(sessionStorage),
    router: [router.state.location, router.state.actionData, router.state.loaderData],
    history: window.history.state as unknown,
  };
}

function expectNotKept(app: Opened, ...secrets: string[]) {
  const all = kept(app);
  // The cache is the one the screens use, or finding nothing in it would mean nothing.
  expect(all.queries.length).toBeGreaterThan(0);
  for (const secret of secrets) expect(JSON.stringify(all)).not.toContain(secret);
}

async function fillNewMember(user: Opened['user']) {
  await user.type(await input(en.displayName), 'Cora');
  await user.type(await input(en.username), 'cora');
  await user.type(await input(en.temporaryPassword), SECRET);
  const select = screen.getByLabelText(en.homeBranch, { selector: 'select' });
  await user.selectOptions(select, 'mnl');
  await user.click(screen.getByRole('checkbox', { name: en.consent }));
}

async function openReset(user: Opened['user']) {
  await user.click(await button(en.resetPassword));
  await user.type(await input(en.temporaryPassword), SECRET);
}

describe('the temporary password is not kept', () => {
  it.each(FAILURES)('create: after %s and after success', async (_name, failure) => {
    const server = fakeServer();
    server.answer('POST /customers', ...failure);
    const app = open(server, '/members');
    await app.user.click(await screen.findByRole('link', { name: en.add }));
    await fillNewMember(app.user);
    await app.user.click(await button(common.create));
    await waitFor(() => expect(server.sent('POST /customers')).not.toHaveLength(0));
    await settled();
    expect(server.sent('POST /customers')).toHaveLength(failure.length);
    expectNotKept(app, SECRET);

    await app.user.click(await button(common.create));
    expect(await screen.findByText(en.created)).toBeTruthy();
    expect(server.sent('POST /customers').at(-1)?.body?.temporaryPassword).toBe(SECRET);
    expectNotKept(app, SECRET);
    expect(document.body.innerHTML).not.toContain(SECRET);
  });

  it.each(FAILURES)('reset: after %s and after success', async (_name, failure) => {
    const server = fakeServer();
    server.answer('POST /customers/mia/reset-password', ...failure);
    const app = open(server, '/members/mia');
    await openReset(app.user);
    await app.user.click(confirm(en.resetPassword));
    await waitFor(() =>
      expect(server.sent('POST /customers/mia/reset-password')).not.toHaveLength(0),
    );
    await settled();
    expect(server.sent('POST /customers/mia/reset-password')).toHaveLength(failure.length);
    expectNotKept(app, SECRET);

    await app.user.click(confirm(en.resetPassword));
    expect(await screen.findByText(en.passwordReset)).toBeTruthy();
    expectNotKept(app, SECRET);
    expect(document.body.innerHTML).not.toContain(SECRET);
    // Opened again, the field is empty.
    await app.user.click(await button(en.resetPassword));
    expect((await input(en.temporaryPassword)).getAttribute('value')).toBe('');
  });
});

describe(
  'a retry repeats the idempotency key, an edited request gets a new one',
  {
    timeout: 30_000,
  },
  () => {
    /** One press of the button, with whatever the client repeats by itself. */
    const pressed = async (server: Server, line: string, press: () => Promise<void>) => {
      const before = server.sent(line).length;
      await press();
      await waitFor(() => expect(server.sent(line).length).toBeGreaterThan(before));
      await settled();
      return server.sent(line).slice(before);
    };
    /** Two failed presses of the same request: one key for every attempt of both. */
    const retried = async (server: Server, line: string, press: () => Promise<void>) => {
      const calls = [
        ...(await pressed(server, line, press)),
        ...(await pressed(server, line, press)),
      ];
      const keys = new Set(calls.map((call) => call.key));
      expect(keys.size).toBe(1);
      expect(calls[0]?.key).toBeTruthy();
      return calls[0]!.key;
    };
    const changed = async (
      server: Server,
      line: string,
      before: string | undefined,
      press: () => Promise<void>,
    ) => {
      const sentBefore = server.sent(line).length;
      await press();
      await waitFor(() => expect(server.sent(line).length).toBeGreaterThan(sentBefore));
      const next = server.sent(line)[sentBefore];
      expect(next?.key).toBeTruthy();
      expect(next?.key).not.toBe(before);
    };

    it.each(FAILURES)('create, after %s', async (_name, failure) => {
      const server = fakeServer();
      server.answer('POST /customers', ...failure, ...failure);
      const { user } = open(server, '/members/new');
      await fillNewMember(user);
      const press = async () => user.click(await button(common.create));
      const key = await retried(server, 'POST /customers', press);
      await user.type(await input(en.displayName), ' B');
      await changed(server, 'POST /customers', key, press);
      expect(await screen.findByText(en.created)).toBeTruthy();
    });

    it.each(FAILURES)('reset password, after %s', async (_name, failure) => {
      const line = 'POST /customers/mia/reset-password';
      const server = fakeServer();
      server.answer(line, ...failure, ...failure);
      const { user } = open(server, '/members/mia');
      await openReset(user);
      const press = () => user.click(confirm(en.resetPassword));
      const key = await retried(server, line, press);
      const password = await input(en.temporaryPassword);
      await user.clear(password);
      await user.type(password, OTHER_SECRET);
      await changed(server, line, key, press);
      expect(await screen.findByText(en.passwordReset)).toBeTruthy();
    });

    it.each(FAILURES)('disable, after %s', async (_name, failure) => {
      const line = 'POST /customers/mia/disable';
      const server = fakeServer();
      server.answer(line, ...failure, ...failure);
      const { user } = open(server, '/members/mia');
      await user.click(await button(en.disable));
      await user.type(await input(common.reason), 'First');
      const press = () => user.click(confirm(en.disable));
      const key = await retried(server, line, press);
      await user.type(await input(common.reason), ' edited');
      await changed(server, line, key, press);
      expect(await screen.findByText(en.disabledDone)).toBeTruthy();
    });
  },
);

describe('server answers', () => {
  it('create: password_too_weak is shown on the password field', async () => {
    const server = fakeServer();
    server.answer('POST /customers', problem(400, 'password_too_weak', 'temporaryPassword'));
    const { user, router } = open(server, '/members/new');
    await fillNewMember(user);
    await user.click(await button(common.create));
    expect(await screen.findByText(errors.field.password_too_weak)).toBeTruthy();
    const password = await input(en.temporaryPassword);
    expect(password.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(password);
    expect(router.state.location.pathname).toBe('/members/new');
  });

  it('reset: password_too_weak is shown on the password field', async () => {
    const server = fakeServer();
    server.answer(
      'POST /customers/mia/reset-password',
      problem(400, 'password_too_weak', 'temporaryPassword'),
    );
    const app = open(server, '/members/mia');
    await openReset(app.user);
    await app.user.click(confirm(en.resetPassword));
    expect(await dialog().findByText(errors.field.password_too_weak)).toBeTruthy();
    expect((await input(en.temporaryPassword)).getAttribute('aria-invalid')).toBe('true');
    expect(screen.queryByText(en.passwordReset)).toBeNull();
    expectNotKept(app, SECRET);
  });

  it('enable: the member is active again', async () => {
    const server = fakeServer(everything, { status: 'disabled' });
    const { user } = open(server, '/members/mia');
    await user.click(await button(en.enable));
    await user.type(await input(common.reason), 'Back again');
    await user.click(confirm(en.enable));
    expect(await screen.findByText(en.enabledDone)).toBeTruthy();
    expect(await button(en.disable)).toBeTruthy();
    expect(screen.queryByRole('button', { name: en.enable })).toBeNull();
    const [call] = server.sent('POST /customers/mia/enable');
    expect(call?.body).toEqual({ version: 1, reason: 'Back again' });
    expect(call?.key).toBeTruthy();
  });
});

describe('where a member may be added', () => {
  it('manage in one branch: only that branch is offered', async () => {
    open(fakeServer(manageInManila), '/members/new');
    const select = await screen.findByLabelText(en.homeBranch, { selector: 'select' });
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Manila']);
  });

  it('view only: no form at all', async () => {
    const server = fakeServer(viewOnly);
    open(server, '/members/new');
    expect(await screen.findByText(common.noPermission)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: common.create })).toBeNull();
  });
});
