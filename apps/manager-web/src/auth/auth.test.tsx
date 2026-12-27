// The session screens against a stand-in server, through the real api-client.
import type { FetchLike, SessionChannel } from '@club/api-client';
import { resources, type components } from '@club/ui-shared';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { createMemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../app/App';
import { routes } from '../app/routes';
import { createWebClient } from './client';
import { deviceLabel } from './deviceLabel';
import { AuthStore } from './store';

type CurrentOperator = components['schemas']['CurrentOperator'];

const { auth: en, errors: enErrors } = resources.en;
const fil = resources.fil.auth;

const operator = (name: string, over: Partial<CurrentOperator> = {}): CurrentOperator => ({
  id: `id-${name}`,
  username: name,
  displayName: `${name} display`,
  mustChangePassword: false,
  sessionId: `session-${name}`,
  organization: {
    name: 'Club',
    currency: 'PHP',
    timeZone: 'Asia/Manila',
    defaultLocale: 'en-PH',
  },
  branches: [],
  permissions: [{ permission: 'branches.view', allBranches: true }],
  ...over,
});

interface Answer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}
type Override = () => Answer | Promise<Answer> | 'offline' | undefined;

const problem = (status: number, code: string, extra: object = {}): Answer => ({
  status,
  body: { type: 'about:blank', title: code, status, code, ...extra },
});

/** `cookie` stands for the HttpOnly refresh cookie: the operator it belongs to. */
function fakeServer(cookie?: CurrentOperator) {
  const server = {
    cookie,
    password: 'right-password',
    calls: [] as { key: string; url: string; body?: unknown; headers: Record<string, string> }[],
    override: new Map<string, Override>(),
    accounts: new Map<string, CurrentOperator>(),
    sessions: new Map<string, string[]>(),
    revoked: false,
  };
  let tokens = 0;
  const issued = new Map<string, CurrentOperator>();
  const token = (who: CurrentOperator) => {
    const value = `h.${btoa(JSON.stringify({ sid: who.sessionId, n: (tokens += 1) }))}.s`;
    issued.set(value, who);
    return value;
  };
  const signedIn = (who: CurrentOperator) => ({
    accessToken: token(who),
    accessTokenExpiresAt: '2030-01-01T00:00:00Z',
  });

  function handle(key: string, body: unknown, headers: Record<string, string>): Answer {
    const who = issued.get(headers.Authorization?.slice(7) ?? '');
    const live = who && server.cookie?.sessionId === who.sessionId && !server.revoked;
    if (key === 'POST /auth/login') {
      const { username, password } = body as { username: string; password: string };
      const account = server.accounts.get(username);
      if (!account || password !== server.password) return problem(401, 'invalid_credentials');
      server.cookie = account;
      server.revoked = false;
      return { status: 200, body: { ...signedIn(account), operator: account } };
    }
    if (key === 'POST /auth/refresh') {
      return server.cookie && !server.revoked
        ? { status: 200, body: signedIn(server.cookie) }
        : problem(401, 'refresh_token_invalid');
    }
    if (!live) return problem(401, 'unauthenticated');
    if (key === 'POST /auth/logout') {
      server.cookie = undefined;
      return { status: 204 };
    }
    if (key === 'GET /auth/me') return { status: 200, body: server.cookie };
    if (key === 'POST /auth/change-password') {
      const change = body as { currentPassword: string; newPassword: string };
      if (change.currentPassword !== server.password) {
        return problem(403, 'current_password_incorrect');
      }
      server.password = change.newPassword;
      server.cookie = { ...server.cookie!, mustChangePassword: false };
      return { status: 204 };
    }
    if (key === 'GET /auth/sessions') {
      const items = [who.sessionId, ...(server.sessions.get(who.username) ?? [])].map((id) => ({
        id,
        app: 'manager_web',
        deviceLabel: id === who.sessionId ? `${who.username} here` : id,
        createdAt: '2026-12-01T00:00:00Z',
        expiresAt: '2026-12-08T00:00:00Z',
        absoluteExpiresAt: '2026-12-31T00:00:00Z',
        current: id === who.sessionId,
      }));
      return { status: 200, body: { items, page: {} } };
    }
    if (key.startsWith('DELETE /auth/sessions/')) {
      const id = key.split('/').at(-1)!;
      const own = server.sessions.get(who.username) ?? [];
      if (!own.includes(id)) return problem(404, 'not_found');
      server.sessions.set(
        who.username,
        own.filter((other) => other !== id),
      );
      return { status: 204 };
    }
    return problem(404, 'not_found');
  }

  const fetch: FetchLike = async (url, init) => {
    const key = `${init.method} ${url.replace('/api/v1', '').split('?')[0]}`;
    const body: unknown = init.body === undefined ? undefined : JSON.parse(init.body);
    server.calls.push({ key, url, body, headers: init.headers });
    const override = server.override.get(key)?.();
    if (override === 'offline') throw new TypeError('offline');
    const answer = (await override) ?? handle(key, body, init.headers);
    return {
      status: answer.status,
      headers: { get: (name) => answer.headers?.[name] ?? null },
      text: () => Promise.resolve(answer.body === undefined ? '' : JSON.stringify(answer.body)),
    };
  };
  const count = (key: string) => server.calls.filter((call) => call.key === key).length;
  return Object.assign(server, { fetch, count, handle });
}

type Server = ReturnType<typeof fakeServer>;

const ana = operator('ana');
const ben = operator('ben');

function serverWith(cookie?: CurrentOperator, ...others: CurrentOperator[]) {
  const server = fakeServer(cookie);
  for (const account of [ana, ben, ...others]) server.accounts.set(account.username, account);
  return server;
}

function open(server: Server, path = '/') {
  let receive: (message: unknown) => void = () => {};
  const posted: unknown[] = [];
  const channel: SessionChannel = {
    post: (message) => posted.push(message),
    listen: (listener) => {
      receive = listener;
    },
  };
  const client = createWebClient({
    fetch: server.fetch,
    auth: { platform: 'web', lock: (work) => work(), channel },
  });
  const store = new AuthStore(client);
  void store.start();
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const view = render(<App router={router} auth={store} />);
  return {
    ...view,
    store,
    router,
    posted,
    user: userEvent.setup(),
    otherTab: (message: unknown) => act(() => receive(message)),
  };
}

type View = ReturnType<typeof open>;

const signInButton = () => screen.findByRole('button', { name: en.signIn });
const heading = () => screen.getByRole('heading', { level: 1 }).textContent;
const home = () => screen.findByRole('navigation');
const signOut = (view: View) => view.user.click(screen.getByRole('button', { name: en.signOut }));

async function signIn(view: View, username = 'ana', password = 'right-password') {
  await signInButton();
  await view.user.clear(screen.getByLabelText(en.username));
  await view.user.type(screen.getByLabelText(en.username), username);
  await view.user.type(screen.getByLabelText(en.password, { selector: 'input' }), password);
  await view.user.click(screen.getByRole('button', { name: en.signIn }));
}

async function changePassword(view: View, current: string, next: string) {
  const type = async (label: string, value: string) => {
    const input = screen.getByLabelText(label, { selector: 'input' });
    await view.user.clear(input);
    await view.user.type(input, value);
  };
  await type(en.currentPassword, current);
  await type(en.newPassword, next);
  await type(en.confirmNewPassword, next);
  await view.user.click(screen.getByRole('button', { name: en.changePassword }));
}

/** The text of every alert region, errors and notices together. */
const alerts = () =>
  screen
    .queryAllByRole('alert')
    .map((region) => region.textContent)
    .join(' ');

async function violations() {
  const result = await axe.run(document, { rules: { 'color-contrast': { enabled: false } } });
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((node) => node.html).join(' | ')}`);
}

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe('sign-in', () => {
  it('a first visit shows the form, without claiming that a session ended', async () => {
    const view = open(serverWith());
    await signInButton();
    expect(heading()).toBe(en.signIn);
    expect(alerts().trim()).toBe('');
    expect(document.activeElement).toBe(screen.getByLabelText(en.username));
    view.unmount();
  });

  it('signs in, keeps no token in storage or addresses, and moves focus to the content', async () => {
    const server = serverWith();
    const view = open(server);
    await signIn(view);
    await home();
    expect(document.activeElement).toBe(screen.getByRole('main'));
    const login = server.calls.find((call) => call.key === 'POST /auth/login')!;
    expect(login.body).toMatchObject({ username: 'ana', password: 'right-password' });
    expect(localStorage.length + sessionStorage.length).toBe(0);
    expect(document.cookie).toBe('');
    for (const call of server.calls) expect(call.url).not.toMatch(/password|h\.ey/);
    expect(view.router.state.location.search).toBe('');
  });

  it('works by keyboard, and one request is sent however often the button is pressed', async () => {
    const server = serverWith();
    let release: () => void = () => {};
    server.override.set('POST /auth/login', () =>
      new Promise<void>((resolve) => (release = resolve)).then(() =>
        problem(401, 'invalid_credentials'),
      ),
    );
    const view = open(server);
    await signInButton();
    await view.user.keyboard('ana{Tab}secret');
    await view.user.keyboard('{Enter}{Enter}');
    const busy = screen.getByRole('button', { name: en.signingIn });
    expect(busy.getAttribute('aria-disabled')).toBe('true');
    expect(busy.hasAttribute('disabled')).toBe(false);
    await view.user.click(busy);
    expect(server.count('POST /auth/login')).toBe(1);
    act(() => release());
    await waitFor(() => expect(alerts()).toContain(enErrors.problem.invalid_credentials));
    expect(screen.getByLabelText(en.password, { selector: 'input' })).toHaveProperty('value', '');
  });

  it('checks the fields before asking the server and ties each error to its field', async () => {
    const server = serverWith();
    const view = open(server);
    await view.user.click(await signInButton());
    const username = screen.getByLabelText(en.username);
    expect(username.getAttribute('aria-invalid')).toBe('true');
    const described = document.getElementById(username.getAttribute('aria-describedby')!);
    expect(described?.textContent).toBe(enErrors.field.required);
    expect(alerts()).toContain(enErrors.problem.validation_failed);
    expect(document.activeElement).toBe(username);
    expect(server.count('POST /auth/login')).toBe(0);
    expect(await violations()).toEqual([]);
  });

  it.each([
    ['90', 'Too many failed attempts. Try again in 1 min 30 s.'],
    ['30', 'Too many failed attempts. Try again in 30 s.'],
    [undefined, en.lockedOut],
  ])('a lockout with Retry-After %s says how long to wait', async (seconds, message) => {
    const server = serverWith();
    server.override.set('POST /auth/login', () => ({
      ...problem(429, 'rate_limited'),
      ...(seconds === undefined ? {} : { headers: { 'Retry-After': seconds } }),
    }));
    const view = open(server);
    await signIn(view);
    await waitFor(() => expect(alerts()).toContain(message));
  });

  it('says so in Filipino too', async () => {
    localStorage.setItem('club.language', 'fil');
    const server = serverWith();
    server.override.set('POST /auth/login', () => ({
      ...problem(429, 'rate_limited'),
      headers: { 'Retry-After': '61' },
    }));
    const view = open(server);
    await view.user.click(await screen.findByRole('button', { name: fil.signIn }));
    await view.user.type(screen.getByLabelText(fil.username), 'ana');
    await view.user.type(screen.getByLabelText(fil.password, { selector: 'input' }), 'x');
    await view.user.click(screen.getByRole('button', { name: fil.signIn }));
    await waitFor(() => expect(alerts()).toContain('pagkalipas ng 1 min 1 s'));
    expect(await violations()).toEqual([]);
  });
});

describe('restore and revocation', () => {
  it('a reload restores the operator from the cookie and /auth/me', async () => {
    const server = serverWith(ana);
    open(server, '/branches');
    await home();
    expect(heading()).toBe(resources.en.shell.branches);
    expect(server.calls.map((call) => call.key)).toEqual([
      'POST /auth/refresh',
      'GET /auth/me',
      'GET /auth/activity',
      'GET /branches',
    ]);
  });

  it('an unreachable server is an error with retry, not a sign-out', async () => {
    const server = serverWith(ana);
    let down = true;
    server.override.set('POST /auth/refresh', () => (down ? 'offline' : undefined));
    const view = open(server);
    await screen.findByText(resources.en.shell.offlineTitle, {}, { timeout: 4000 });
    expect(screen.queryByRole('button', { name: en.signIn })).toBeNull();
    down = false;
    await view.user.click(screen.getByRole('button', { name: resources.en.common.retry }));
    await home();
  });

  it('a revoked session returns to sign-in on the next check', async () => {
    const server = serverWith(ana);
    const view = open(server);
    await home();
    server.revoked = true;
    act(() => void window.dispatchEvent(new Event('focus')));
    await signInButton();
    expect(alerts()).toContain(en.sessionEnded);
    expect(view.store.getSnapshot().operator.status).toBe('signed-out');
  });

  it('checks every minute while visible', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const server = serverWith(ana);
      open(server);
      await home();
      server.revoked = true;
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      await signInButton();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed background check changes nothing', async () => {
    const server = serverWith(ana);
    const view = open(server);
    await home();
    server.override.set('GET /auth/me', () => problem(500, 'internal_error'));
    await act(() => view.store.check());
    expect(screen.getByRole('navigation')).toBeTruthy();
  });
});

describe('sign-out', () => {
  it('refreshes first, then confirms it', async () => {
    const server = serverWith(ana);
    const view = open(server);
    await home();
    server.calls.length = 0;
    await signOut(view);
    await signInButton();
    expect(server.calls.map((call) => call.key)).toEqual([
      'POST /auth/refresh',
      'POST /auth/logout',
    ]);
    expect(screen.getByText(en.signedOut).closest('[role=status]')).not.toBeNull();
  });

  it('without a connection keeps the operator signed in and says so', async () => {
    const server = serverWith(ana);
    const view = open(server);
    await home();
    server.override.set('POST /auth/refresh', () => 'offline');
    await signOut(view);
    await waitFor(() => expect(alerts()).toContain(en.signOutFailed), { timeout: 4000 });
    expect(screen.getByRole('navigation')).toBeTruthy();
    expect(screen.queryByText(en.signedOut)).toBeNull();
  });

  it('keeps the button focusable while signing out, and signs out once', async () => {
    const server = serverWith(ana);
    const view = open(server);
    await home();
    let release: () => void = () => {};
    server.override.set('POST /auth/logout', () =>
      new Promise<void>((resolve) => (release = resolve)).then(() => problem(500, 'x')),
    );
    await signOut(view);
    const button = await screen.findByRole('button', { name: en.signingOut });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.hasAttribute('disabled')).toBe(false);
    await view.user.keyboard('{Enter}');
    await waitFor(() => expect(server.count('POST /auth/logout')).toBe(1));
    act(() => release());
    await waitFor(() => expect(alerts()).toContain(en.signOutFailed));
    expect(document.activeElement).toBe(button);
    expect(server.count('POST /auth/logout')).toBe(1);
  });

  it('from the phone menu closes it, so that the outcome can be read', async () => {
    const server = serverWith(ana);
    const view = open(server);
    await home();
    server.override.set('POST /auth/refresh', () => 'offline');
    await view.user.click(screen.getByRole('button', { name: resources.en.shell.openMenu }));
    const menu = screen.getByRole('dialog');
    await view.user.click(within(menu).getByRole('button', { name: en.signOut }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(alerts()).toContain(en.signOutFailed), { timeout: 4000 });
  });

  it.each([
    ['en', en],
    ['fil', fil],
  ])('that cannot be confirmed is explained, not shown as success (%s)', async (lang, strings) => {
    localStorage.setItem('club.language', lang);
    const server = serverWith(ana);
    server.override.set('POST /auth/logout', () => problem(401, 'unauthenticated'));
    const view = open(server);
    await home();
    await view.user.click(screen.getByRole('button', { name: strings.signOut }));
    await screen.findByRole('button', { name: strings.signIn });
    expect(alerts()).toContain(strings.signOutUnconfirmed);
    expect(screen.queryByText(strings.signedOut)).toBeNull();
    expect(screen.queryByText(strings.sessionEnded)).toBeNull();
    expect(await violations()).toEqual([]);
  });

  it('a session ended in another tab returns this one to sign-in', async () => {
    const view = open(serverWith(ana));
    await home();
    view.otherTab({ type: 'signed_out' });
    await signInButton();
    expect(alerts()).toContain(en.endedInAnotherTab);
  });
});

describe('nothing of one operator reaches the next', () => {
  it('drops the cache, and a late answer is not shown', async () => {
    const server = serverWith(ana);
    let release: () => void = () => {};
    let held: Promise<Answer> | undefined;
    server.override.set('GET /auth/sessions', () => {
      if (held) return undefined;
      // Ana's list, answered only after Ben is on the screen.
      const answer = server.handle('GET /auth/sessions', undefined, server.calls.at(-1)!.headers);
      held = new Promise<void>((resolve) => (release = resolve)).then(() => answer);
      return held;
    });
    const view = open(server, '/account');
    await waitFor(() => expect(held).toBeDefined());
    const anaCache = view.store.getSnapshot().queryClient;
    await signOut(view);
    await signIn(view, 'ben');
    await screen.findByText('ben here');
    act(() => release());
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.queryByText('ana here')).toBeNull();
    expect(anaCache.getQueryCache().getAll()).toEqual([]);
    expect(view.store.getSnapshot().queryClient).not.toBe(anaCache);
    expect(
      JSON.stringify(view.store.getSnapshot().queryClient.getQueryCache().getAll()),
    ).not.toMatch(/ana here/);
  });

  it('a sign-in in another tab replaces the operator and the cache', async () => {
    const server = serverWith(ana);
    const view = open(server, '/account');
    await screen.findByText('ana here');
    server.cookie = ben;
    view.otherTab({ type: 'signed_in' });
    await screen.findByText('ben here');
    expect(screen.queryByText('ana here')).toBeNull();
    expect(screen.queryByText(/ana display/)).toBeNull();
  });

  it('signs out a live session before signing in another operator', async () => {
    const server = serverWith(ana);
    const view = open(server);
    await home();
    server.calls.length = 0;
    await act(() => view.store.login({ username: 'ben', password: 'right-password' }));
    expect(server.calls.map((call) => call.key)).toEqual([
      'POST /auth/refresh',
      'POST /auth/logout',
      'POST /auth/login',
      'GET /auth/activity',
    ]);
  });
});

describe('forced password change', () => {
  const forced = operator('cara', { mustChangePassword: true });

  it('shows only the change and sign-out until it is done', async () => {
    const server = serverWith(undefined, forced);
    const view = open(server, '/branches');
    await signIn(view, 'cara');
    await screen.findByText(en.mustChangePassword);
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.getByRole('button', { name: en.signOut })).toBeTruthy();
    expect(await violations()).toEqual([]);
    await changePassword(view, 'right-password', 'a-new-password');
    await home();
    expect(screen.getByText(en.otherDevicesSignedOut).closest('[role=status]')).not.toBeNull();
    const sent = server.calls.find((call) => call.key === 'POST /auth/change-password')!;
    expect(sent.body).toEqual({
      currentPassword: 'right-password',
      newPassword: 'a-new-password',
    });
    expect(sent.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('a lost answer for a change that happened is found out from the profile', async () => {
    const server = serverWith(forced);
    const view = open(server);
    await screen.findByText(en.mustChangePassword);
    server.override.set('POST /auth/change-password', () => {
      const call = server.calls.at(-1)!;
      server.handle(call.key, call.body, call.headers);
      return 'offline';
    });
    await changePassword(view, 'right-password', 'a-new-password');
    await home();
    expect(screen.queryByText(en.currentPasswordWrong)).toBeNull();
  });

  it('a lost answer otherwise is unknown, and a later refusal is not just a wrong password', async () => {
    const server = serverWith(forced);
    const view = open(server);
    await screen.findByText(en.mustChangePassword);
    server.override.set('POST /auth/change-password', () => 'offline');
    await changePassword(view, 'right-password', 'a-new-password');
    await waitFor(() => expect(alerts()).toContain(en.passwordOutcomeUnknown));
    server.override.set('POST /auth/change-password', () =>
      problem(403, 'current_password_incorrect'),
    );
    await changePassword(view, 'right-password', 'a-new-password');
    await waitFor(() => expect(alerts()).toContain(en.passwordRefusedAfterUnknown));
    expect(alerts()).not.toContain(en.currentPasswordWrong);
    const keys = server.calls
      .filter((call) => call.key === 'POST /auth/change-password')
      .map((call) => call.headers['Idempotency-Key']);
    // The same key until the server gave an answer.
    expect(keys[1]).toBe(keys[0]);
  });

  it('keeps the key when the retry of an unanswered request is rate limited', async () => {
    const server = serverWith(ana);
    server.override.set('POST /auth/change-password', () => 'offline');
    const view = open(server, '/account');
    await screen.findByText('ana here');
    await changePassword(view, 'right-password', 'a-new-password');
    await waitFor(() => expect(alerts()).toContain(en.passwordOutcomeUnknown));
    server.override.set('POST /auth/change-password', () => ({
      ...problem(429, 'rate_limited'),
      headers: { 'Retry-After': '45' },
    }));
    await view.user.click(screen.getByRole('button', { name: en.changePassword }));
    await waitFor(() => expect(alerts()).toContain('Try again in 45 s.'));
    server.override.clear();
    await view.user.click(screen.getByRole('button', { name: en.changePassword }));
    await screen.findByText(en.otherDevicesSignedOut);
    const keys = server.calls
      .filter((call) => call.key === 'POST /auth/change-password')
      .map((call) => call.headers['Idempotency-Key']);
    expect(keys).toEqual([keys[0], keys[0], keys[0]]);
  });

  it.each([
    ['the answer arrived', false],
    ['the answer was lost', true],
  ])('moves focus to the content after a forced change when %s', async (_name, lost) => {
    const server = serverWith(forced);
    const view = open(server);
    await screen.findByText(en.mustChangePassword);
    if (lost) {
      server.override.set('POST /auth/change-password', () => {
        const call = server.calls.at(-1)!;
        server.handle(call.key, call.body, call.headers);
        return 'offline';
      });
    }
    await changePassword(view, 'right-password', 'a-new-password');
    await home();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('main')));
    expect(view.store.takeFocusRequest()).toBe(false);
  });

  it('a voluntary change leaves no focus request behind', async () => {
    const server = serverWith(ana);
    const view = open(server, '/account');
    await screen.findByText('ana here');
    await changePassword(view, 'right-password', 'a-new-password');
    await screen.findByText(en.otherDevicesSignedOut);
    expect(view.store.takeFocusRequest()).toBe(false);
  });

  it.each([
    ['newPassword', en.newPassword, 422, 'validation_failed', 'password_too_weak'],
    ['currentPassword', en.currentPassword, 403, 'current_password_incorrect', undefined],
  ])('focuses %s when the server rejects it', async (_name, label, status, code, field) => {
    const server = serverWith(ana);
    server.override.set('POST /auth/change-password', () =>
      problem(status, code, field ? { errors: [{ pointer: '/newPassword', code: field }] } : {}),
    );
    const view = open(server, '/account');
    await screen.findByText('ana here');
    await changePassword(view, 'right-password', 'a-new-password');
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText(label, { selector: 'input' })),
    );
  });

  it('keeps the button focusable while busy, and sends once', async () => {
    const server = serverWith(ana);
    let release: () => void = () => {};
    server.override.set('POST /auth/change-password', () =>
      new Promise<void>((resolve) => (release = resolve)).then(() => problem(429, 'rate_limited')),
    );
    const view = open(server, '/account');
    await screen.findByText('ana here');
    await changePassword(view, 'right-password', 'a-new-password');
    const button = screen.getByRole('button', { name: en.changingPassword });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.hasAttribute('disabled')).toBe(false);
    expect(document.activeElement).toBe(button);
    await view.user.keyboard('{Enter}{Enter}');
    expect(server.count('POST /auth/change-password')).toBe(1);
    act(() => release());
    await waitFor(() => expect(alerts()).toContain(enErrors.problem.rate_limited));
    expect(document.activeElement).toBe(button);
  });

  it('a voluntary change with a 5xx answer is unknown too', async () => {
    const server = serverWith(ana);
    server.override.set('POST /auth/change-password', () => problem(502, 'internal_error'));
    const view = open(server, '/account');
    await screen.findByText('ana here');
    await changePassword(view, 'right-password', 'a-new-password');
    await waitFor(() => expect(alerts()).toContain(en.passwordOutcomeUnknown));
  });

  it.each([
    [
      'a wrong current password',
      problem(403, 'current_password_incorrect'),
      en.currentPasswordWrong,
    ],
    [
      'a weak password',
      problem(422, 'validation_failed', {
        errors: [{ pointer: '/newPassword', code: 'password_too_weak' }],
      }),
      enErrors.field.password_too_weak,
    ],
    [
      'too many attempts',
      { ...problem(429, 'rate_limited'), headers: { 'Retry-After': '45' } },
      'Too many attempts. Try again in 45 s.',
    ],
    [
      'a long wait',
      { ...problem(429, 'rate_limited'), headers: { 'Retry-After': '90' } },
      'Too many attempts. Try again in 1 min 30 s.',
    ],
  ])('explains %s', async (_name, answer, text) => {
    const server = serverWith(forced);
    server.override.set('POST /auth/change-password', () => answer);
    const view = open(server);
    await screen.findByText(en.mustChangePassword);
    await changePassword(view, 'right-password', 'a-new-password');
    await waitFor(() => expect(document.body.textContent).toContain(text));
  });

  it('an expired temporary password ends the session and says why', async () => {
    const server = serverWith(forced);
    server.override.set('POST /auth/change-password', () => {
      server.override.set('POST /auth/refresh', () => problem(401, 'refresh_token_invalid'));
      return problem(403, 'temporary_password_expired');
    });
    const view = open(server);
    await screen.findByText(en.mustChangePassword);
    await changePassword(view, 'right-password', 'a-new-password');
    await signInButton();
    expect(alerts()).toContain(en.temporaryExpired);
  });
});

describe('own sessions', () => {
  it('lists them and ends another one', async () => {
    const server = serverWith(ana);
    server.sessions.set('ana', ['old-phone']);
    const view = open(server, '/account');
    const phone = (await screen.findByText('old-phone')).closest('li')!;
    const mine = screen.getByText('ana here').closest('li')!;
    expect(within(mine).getByText(en.thisDevice)).toBeTruthy();
    // The absolute end (31 December), not the idle expiry (8 December) that use moves along.
    expect(within(phone).getByText('Ends Dec 31, 2026, 8:00 AM at the latest')).toBeTruthy();
    expect(within(mine).getByRole('button', { name: en.signOut })).toBeTruthy();
    expect(await violations()).toEqual([]);
    await view.user.click(within(phone).getByRole('button'));
    await waitFor(() => expect(screen.queryByText('old-phone')).toBeNull());
    expect(screen.getByText(en.sessionEndedOk)).toBeTruthy();
  });

  it('a session that was already gone is said to be so', async () => {
    const server = serverWith(ana);
    server.sessions.set('ana', ['old-phone']);
    const view = open(server, '/account');
    const phone = (await screen.findByText('old-phone')).closest('li')!;
    server.sessions.set('ana', []);
    await view.user.click(within(phone).getByRole('button'));
    await screen.findByText(en.sessionAlreadyEnded);
    expect(screen.queryByText('old-phone')).toBeNull();
  });

  it('shows an error with retry', async () => {
    const server = serverWith(ana);
    server.override.set('GET /auth/sessions', () => problem(500, 'internal_error'));
    const view = open(server, '/account');
    await screen.findByText(enErrors.problem.internal_error);
    server.override.clear();
    await view.user.click(screen.getByRole('button', { name: resources.en.common.retry }));
    await screen.findByText('ana here');
  });
});

describe('device label', () => {
  it.each([
    ['Mozilla/5.0 (Windows NT 10.0) AppleWebKit Chrome/140 Safari/537 Edg/140', 'Edge, Windows'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 19) AppleWebKit Version/19 Safari/604', 'Safari, iOS'],
    ['something else', undefined],
  ])('%s', (agent, label) => {
    expect(deviceLabel(agent)).toBe(label);
  });
});
