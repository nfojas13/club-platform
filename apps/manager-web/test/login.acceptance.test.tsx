/**
 * P1-25 acceptance tests: web login and session handling. Written from docs/PLAN.md, the contract
 * and ADR 0007. The real App, AuthStore and api-client run; only the network is a fake server that
 * follows the contract (packages/contracts). The browser's cookie jar is inside the fake: the
 * refresh token is HttpOnly, so no script ever sees it.
 */
import { resources, type components, type PermissionKey } from '@club/ui-shared';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, PROFILE_CHECK_MS } from '../src/app/App';
import { routes } from '../src/app/routes';
import { createWebClient } from '../src/auth/client';
import { AuthStore } from '../src/auth/store';

type Operator = components['schemas']['CurrentOperator'];

const { en, fil } = resources;

// ---------------------------------------------------------------- a fake server, per the contract

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

interface Account {
  id: string;
  username: string;
  displayName: string;
  password: string;
  mustChange: boolean;
  temporaryExpired: boolean;
  permissions: PermissionKey[];
}
interface ServerSession {
  id: string;
  operatorId: string;
  label: string;
  revoked: boolean;
}
interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, string> | undefined;
}
interface Answer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

const problem = (status: number, code: string, headers?: Record<string, string>): Answer => ({
  status,
  body: { status, code, title: code },
  ...(headers ? { headers } : {}),
});

class FakeServer {
  readonly calls: Call[] = [];
  readonly accounts: Account[] = [];
  readonly sessions: ServerSession[] = [];
  readonly tokens = new Map<string, { sid: string; expired: boolean }>();
  /** The browser's cookie jar: which session the refresh cookie belongs to. */
  cookie: string | undefined;
  pageSize = 50;
  #n = 1000;
  #idempotent = new Map<string, { body: string; answer: Answer }>();
  #rules: {
    match: string;
    times: number;
    run: (handle: () => Answer, call: Call) => Promise<Answer>;
  }[] = [];

  addAccount(username: string, over: Partial<Account> = {}): Account {
    const account: Account = {
      id: uuid(++this.#n),
      username,
      displayName: `Name ${username}`,
      password: `${username}-password-1`,
      mustChange: false,
      temporaryExpired: false,
      permissions: ['operators.view'],
      ...over,
    };
    this.accounts.push(account);
    return account;
  }

  openSession(account: Account, label: string): ServerSession {
    const session = { id: uuid(++this.#n), operatorId: account.id, label, revoked: false };
    this.sessions.push(session);
    return session;
  }

  live(account: Account): ServerSession[] {
    return this.sessions.filter((s) => s.operatorId === account.id && !s.revoked);
  }

  expireAccessTokens(): void {
    for (const token of this.tokens.values()) token.expired = true;
  }

  /** "METHOD /path" of every request, in order. */
  log(filter = ''): string[] {
    return this.calls.map((c) => `${c.method} ${c.path}`).filter((line) => line.includes(filter));
  }

  /** Answers these requests with something else; `handle()` performs the real effect. */
  intercept(
    match: string,
    run: (handle: () => Answer, call: Call) => Promise<Answer> | Answer,
    times = Infinity,
  ): void {
    this.#rules.unshift({ match, times, run: async (h, c) => run(h, c) });
  }

  fail(match: string, answer: Answer, times = Infinity): void {
    this.intercept(match, () => answer, times);
  }

  /** No answer at all. `apply` says whether the server did the work before the line dropped. */
  drop(match: string, { apply = false, times = Infinity } = {}): void {
    this.intercept(
      match,
      (handle) => {
        if (apply) handle();
        throw new TypeError('Failed to fetch');
      },
      times,
    );
  }

  /** Works out the answer at once, and delivers it when released. */
  hold(match: string): { release: () => Promise<void>; arrived: () => number } {
    const gates: (() => void)[] = [];
    this.intercept(match, async (handle) => {
      const answer = handle();
      await new Promise<void>((resolve) => gates.push(resolve));
      return answer;
    });
    return {
      arrived: () => gates.length,
      release: async () => {
        this.#rules = this.#rules.filter((r) => r.match !== match);
        await act(async () => {
          gates.splice(0).forEach((open) => open());
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      },
    };
  }

  readonly fetch = async (
    url: string,
    init: { method?: string; headers?: unknown; body?: unknown },
  ) => {
    const address = new URL(url, 'http://localhost');
    const call: Call = {
      method: init.method ?? 'GET',
      path: address.pathname.replace('/api/v1', '') + address.search,
      headers: { ...(init.headers as Record<string, string>) },
      body:
        init.body === undefined
          ? undefined
          : (JSON.parse(init.body as string) as Record<string, string>),
    };
    this.calls.push(call);
    const line = `${call.method} ${call.path}`;
    const rule = this.#rules.find((r) => line.startsWith(r.match) && r.times > 0);
    let answer: Answer;
    if (rule) {
      rule.times -= 1;
      answer = await rule.run(() => this.#handle(call), call);
    } else {
      answer = this.#handle(call);
    }
    const headers = new Headers(answer.headers);
    return {
      status: answer.status,
      ok: answer.status < 300,
      headers,
      text: () => Promise.resolve(answer.body === undefined ? '' : JSON.stringify(answer.body)),
    };
  };

  #issue(session: ServerSession) {
    const token = `${b64({ alg: 'HS256' })}.${b64({ sid: session.id, n: ++this.#n })}.sig`;
    this.tokens.set(token, { sid: session.id, expired: false });
    return {
      accessToken: token,
      accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
    };
  }

  #profile(account: Account, session: ServerSession): Operator {
    return {
      id: account.id,
      username: account.username,
      displayName: account.displayName,
      mustChangePassword: account.mustChange,
      sessionId: session.id,
      organization: {
        name: 'Zeta Org',
        currency: 'PHP',
        timeZone: 'Asia/Manila',
        defaultLocale: 'en-PH',
      },
      branches: [],
      permissions: account.permissions.map((permission) => ({ permission, allBranches: true })),
    };
  }

  #handle(call: Call): Answer {
    const [path, query] = call.path.split('?') as [string, string?];
    const route = `${call.method} ${path}`;
    const csrf = call.headers['X-Requested-With'] === 'club-web';

    if (route === 'POST /auth/login') {
      const account = this.accounts.find((a) => a.username === call.body?.username);
      if (!account || account.password !== call.body?.password || account.temporaryExpired) {
        return problem(401, 'invalid_credentials');
      }
      const session = this.openSession(account, call.body.deviceLabel ?? 'Unnamed');
      this.cookie = session.id;
      return {
        status: 200,
        body: { ...this.#issue(session), operator: this.#profile(account, session) },
      };
    }
    if (route === 'POST /auth/refresh') {
      if (!csrf) return problem(403, 'csrf_check_failed');
      const session = this.sessions.find((s) => s.id === this.cookie && !s.revoked);
      if (!session) return problem(401, 'refresh_token_invalid');
      return { status: 200, body: this.#issue(session) };
    }

    const bearer = call.headers.Authorization?.replace('Bearer ', '') ?? '';
    const token = this.tokens.get(bearer);
    const session = this.sessions.find((s) => s.id === token?.sid);
    if (!token || token.expired || !session || session.revoked) {
      return problem(401, 'unauthenticated');
    }
    const account = this.accounts.find((a) => a.id === session.operatorId)!;

    if (route === 'POST /auth/logout') {
      session.revoked = true;
      if (this.cookie === session.id) this.cookie = undefined;
      return { status: 204 };
    }
    if (account.temporaryExpired) {
      session.revoked = true;
      return problem(403, 'temporary_password_expired');
    }
    if (route === 'GET /auth/me') return { status: 200, body: this.#profile(account, session) };
    if (route === 'POST /auth/change-password') {
      const key = `${account.id}:${call.headers['Idempotency-Key']}`;
      if (!call.headers['Idempotency-Key']) return problem(400, 'idempotency_key_missing');
      const body = JSON.stringify(call.body);
      const seen = this.#idempotent.get(key);
      if (seen) return seen.body === body ? seen.answer : problem(422, 'idempotency_key_reused');
      if (call.body?.currentPassword !== account.password) {
        return problem(403, 'current_password_incorrect');
      }
      account.password = call.body.newPassword!;
      account.mustChange = false;
      for (const other of this.live(account)) if (other !== session) other.revoked = true;
      for (const t of this.tokens.values()) if (t.sid === session.id) t.expired = true;
      const answer = { status: 204 };
      this.#idempotent.set(key, { body, answer });
      return answer;
    }
    if (account.mustChange) return problem(403, 'password_change_required');
    if (route === 'GET /auth/sessions') {
      const all = this.live(account);
      const from = Number(new URLSearchParams(query).get('cursor') ?? 0);
      const to = from + this.pageSize;
      return {
        status: 200,
        body: {
          items: all.slice(from, to).map((s) => ({
            id: s.id,
            app: 'manager_web',
            deviceLabel: s.label,
            createdAt: '2026-12-23T16:30:00Z',
            expiresAt: '2026-12-30T16:30:00Z',
            absoluteExpiresAt: '2027-01-22T16:30:00Z',
            current: s.id === session.id,
          })),
          page: to < all.length ? { nextCursor: String(to) } : {},
        },
      };
    }
    if (call.method === 'DELETE' && path.startsWith('/auth/sessions/')) {
      const id = path.slice('/auth/sessions/'.length);
      const target = this.live(account).find((s) => s.id === id);
      if (!target) return problem(404, 'not_found');
      target.revoked = true;
      return { status: 204 };
    }
    return problem(404, 'not_found');
  }
}

// ---------------------------------------------------------------- browser stand-ins

/** One BroadcastChannel bus and one Web Locks queue: what the tabs of one browser share. */
function browser() {
  const channels = new Set<Channel>();
  class Channel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor() {
      channels.add(this);
    }
    postMessage(data: unknown) {
      for (const other of channels) {
        if (other !== this) queueMicrotask(() => other.onmessage?.({ data }));
      }
    }
    close() {
      channels.delete(this);
    }
  }
  vi.stubGlobal('BroadcastChannel', Channel);
  let queue: Promise<unknown> = Promise.resolve();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request<T>(_name: string, work: () => Promise<T>): Promise<T> {
        const run = queue.then(work);
        queue = run.catch(() => undefined);
        return run;
      },
    },
  });
}

let server: FakeServer;
let storageWrites: [string, string][];
let databaseUse: string[];

beforeEach(() => {
  server = new FakeServer();
  storageWrites = [];
  databaseUse = [];
  browser();
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called below with its own `this`
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    storageWrites.push([key, String(value)]);
    setItem.call(this, key, value);
  });
  const trap = (name: string) =>
    new Proxy(
      {},
      {
        get: (_, property) => {
          databaseUse.push(`${name}.${String(property)}`);
          return () => undefined;
        },
      },
    );
  vi.stubGlobal('indexedDB', trap('indexedDB'));
  vi.stubGlobal('caches', trap('caches'));
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  document.title = 'Club Manager';
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (navigator as { locks?: unknown }).locks;
  sessionStorage.clear();
});

// ---------------------------------------------------------------- helpers

const newStore = () => new AuthStore(createWebClient({ fetch: server.fetch }));

/** Opening the app, or reloading it: nothing survives but the server and its cookie. */
function open(path = '/') {
  const auth = newStore();
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  void auth.start();
  const view = render(<App router={router} auth={auth} />);
  return { auth, router, ...view };
}

const user = () => userEvent.setup();
const button = (name: string) => screen.getByRole('button', { name });
const signOutButton = () => screen.getAllByRole('button', { name: en.auth.signOut })[0]!;
const signInForm = () => screen.findByRole('button', { name: en.auth.signIn });
const signedIn = () => screen.findByRole('link', { name: en.auth.account });
const goToAccount = async () => user().click(await signedIn());
const alerts = () =>
  screen
    .queryAllByRole('alert')
    .map((node) => node.textContent)
    .join(' | ');
const statuses = () =>
  screen
    .queryAllByRole('status')
    .map((node) => node.textContent)
    .join(' | ');
const page = () => document.body.textContent ?? '';
const tick = (ms = 30) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function fillSignIn(username: string, password: string, strings = en.auth) {
  const who = user();
  await screen.findByRole('button', { name: strings.signIn });
  await who.clear(screen.getByLabelText(strings.username));
  await who.type(screen.getByLabelText(strings.username), username);
  await who.clear(screen.getByLabelText(strings.password));
  await who.type(screen.getByLabelText(strings.password), password);
  await who.click(button(strings.signIn));
}

async function signInAs(account: Account) {
  await fillSignIn(account.username, account.password);
  await signedIn();
}

async function fillChange(current: string, next: string, confirm = next, strings = en.auth) {
  const who = user();
  for (const [label, value] of [
    [strings.currentPassword, current],
    [strings.newPassword, next],
    [strings.confirmNewPassword, confirm],
  ] as const) {
    const input = await screen.findByLabelText(label);
    await who.clear(input);
    if (value) await who.type(input, value);
  }
  await who.click(button(strings.changePassword));
}

const NEW = 'a brand new passphrase';

function expectNoTokenAnywhere(router?: ReturnType<typeof open>['router']) {
  const secrets = [...server.tokens.keys()];
  expect(secrets.length).toBeGreaterThan(0);
  const stored = [
    ...storageWrites.flat(),
    JSON.stringify({ ...localStorage }),
    JSON.stringify({ ...sessionStorage }),
    document.cookie,
    window.location.href,
    JSON.stringify(window.history.state),
    document.documentElement.outerHTML,
    router ? JSON.stringify(router.state.location) : '',
  ].join('\n');
  for (const secret of secrets) expect(stored).not.toContain(secret);
  for (const account of server.accounts) expect(stored).not.toContain(account.password);
  expect(databaseUse).toEqual([]);
}

async function expectAccessible() {
  const result = await axe.run(document.documentElement, {
    rules: { 'color-contrast': { enabled: false } },
  });
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual(
    [],
  );
}

// ---------------------------------------------------------------- login

describe('P1-25 login', () => {
  it('a first visit shows sign-in; the right password signs in', async () => {
    const maria = server.addAccount('maria');
    open();
    await signInForm();
    expect(page()).not.toContain(en.auth.sessionEnded);
    await signInAs(maria);
    const login = server.calls.find((c) => c.path === '/auth/login')!;
    expect(login.body).toMatchObject({ username: 'maria', password: maria.password });
    expect(login.headers.Authorization).toBeUndefined();
    expect(server.live(maria)).toHaveLength(1);
  });

  it('a wrong password is explained, the field is emptied and focused, and nothing is retried', async () => {
    server.addAccount('maria');
    open();
    await fillSignIn('maria', 'not the password');
    await waitFor(() => expect(alerts()).toContain(en.errors.problem.invalid_credentials));
    const password = screen.getByLabelText<HTMLInputElement>(en.auth.password);
    expect(password.value).toBe('');
    expect(document.activeElement).toBe(password);
    expect(server.log('/auth/login')).toHaveLength(1);
  });

  it('an empty form asks for nothing from the server', async () => {
    open();
    await user().click(await signInForm());
    expect(server.log('/auth/login')).toHaveLength(0);
    expect(screen.getByLabelText(en.auth.username).getAttribute('aria-invalid')).toBe('true');
  });

  it('a double submit signs in once', async () => {
    const maria = server.addAccount('maria');
    const held = server.hold('POST /auth/login');
    open();
    const who = user();
    await signInForm();
    await who.type(screen.getByLabelText(en.auth.username), 'maria');
    await who.type(screen.getByLabelText(en.auth.password), `${maria.password}{Enter}{Enter}`);
    await held.release();
    await signedIn();
    expect(server.log('/auth/login')).toHaveLength(1);
    expect(server.live(maria)).toHaveLength(1);
  });

  it('the device label sent obeys the contract', async () => {
    const maria = server.addAccount('maria');
    open();
    await signInAs(maria);
    const label = server.calls.find((c) => c.path === '/auth/login')!.body!.deviceLabel;
    if (label !== undefined) {
      expect(label.length).toBeGreaterThan(0);
      expect(label.length).toBeLessThanOrEqual(100);
    }
  });

  it('with no connection says so, and does not repeat the attempt by itself', async () => {
    server.addAccount('maria');
    server.drop('POST /auth/login');
    open();
    await fillSignIn('maria', 'maria-password-1');
    await waitFor(() => expect(alerts()).toContain(en.errors.network));
    await tick(700);
    expect(server.log('/auth/login')).toHaveLength(1);
  });
});

describe('P1-25 lockout says how long to wait, from Retry-After', () => {
  it.each([
    ['en', '90', /1 min 30 s/],
    ['en', '45', /(?<!min )45 s/],
    ['en', '900', /15 min 0 s/],
    ['fil', '90', /1 min 30 s/],
  ] as const)('%s: Retry-After %s', async (language, seconds, expected) => {
    localStorage.setItem('club.language', language);
    const strings = language === 'en' ? en.auth : fil.auth;
    server.fail('POST /auth/login', problem(429, 'rate_limited', { 'Retry-After': seconds }));
    open();
    await fillSignIn('maria', 'whatever password', strings);
    await waitFor(() => expect(alerts()).toMatch(expected));
    if (language === 'fil') expect(alerts()).toContain('Subukan muli');
    await tick();
    expect(server.log('/auth/login')).toHaveLength(1);
  });

  it('without the header it still says to wait, and invents no number', async () => {
    server.fail('POST /auth/login', problem(429, 'rate_limited'));
    open();
    await fillSignIn('maria', 'whatever password');
    await waitFor(() => expect(alerts()).toContain(en.auth.lockedOut));
    expect(alerts()).not.toMatch(/\d/);
  });

  it('a throttled password change says how long to wait too', async () => {
    const maria = server.addAccount('maria', { mustChange: true });
    server.fail(
      'POST /auth/change-password',
      problem(429, 'rate_limited', { 'Retry-After': '120' }),
    );
    open();
    await fillSignIn('maria', maria.password);
    await fillChange(maria.password, NEW);
    await waitFor(() => expect(alerts()).toMatch(/2 min 0 s/));
  });
});

// ---------------------------------------------------------------- forced change

describe('P1-25 forced password change', () => {
  it('shows nothing but the change and sign-out, on any address, until it is done', async () => {
    const maria = server.addAccount('maria', { mustChange: true });
    const { router } = open('/operators');
    await fillSignIn('maria', maria.password);
    await screen.findByText(en.auth.mustChangePassword);
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(screen.queryByRole('link', { name: en.auth.account })).toBeNull();
    await act(() => router.navigate('/account'));
    expect(screen.queryByText(en.auth.sessions)).toBeNull();
    expect(server.log('/auth/sessions')).toHaveLength(0);
    expect(signOutButton()).toBeTruthy();

    await fillChange(maria.password, NEW);
    await signedIn();
    expect(maria.password).toBe(NEW);
    expect(maria.mustChange).toBe(false);
    const sent = server.calls.find((c) => c.path === '/auth/change-password')!;
    expect(sent.body).toEqual({ currentPassword: 'maria-password-1', newPassword: NEW });
    expect(sent.headers['Idempotency-Key']).toBeTruthy();
    expectNoTokenAnywhere(router);
  });

  it('survives a reload: the change is still demanded', async () => {
    const maria = server.addAccount('maria', { mustChange: true });
    open();
    await fillSignIn('maria', maria.password);
    await screen.findByText(en.auth.mustChangePassword);
    cleanup();
    open('/account');
    await screen.findByText(en.auth.mustChangePassword);
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it.each([
    ['too short', 'short', 'short'],
    ['unchanged', 'maria-password-1', 'maria-password-1'],
    ['mismatched', NEW, `${NEW}x`],
    ['empty', '', ''],
  ])('a %s new password is refused before asking the server', async (_, next, confirm) => {
    const maria = server.addAccount('maria', { mustChange: true });
    open();
    await fillSignIn('maria', maria.password);
    await fillChange(maria.password, next, confirm);
    await tick();
    expect(server.log('/auth/change-password')).toHaveLength(0);
    expect(document.querySelectorAll('[aria-invalid="true"]').length).toBeGreaterThan(0);
  });

  it('shows the reason the server gives for refusing the new password', async () => {
    const maria = server.addAccount('maria', { mustChange: true });
    server.fail('POST /auth/change-password', {
      status: 422,
      body: {
        status: 422,
        code: 'validation_failed',
        title: 'x',
        errors: [{ pointer: '/newPassword', code: 'password_too_weak' }],
      },
    });
    open();
    await fillSignIn('maria', maria.password);
    await fillChange(maria.password, 'password1234');
    await waitFor(() => expect(page()).toContain(en.errors.field.password_too_weak));
  });

  it('a wrong current password is said plainly, and causes no refresh or sign-out', async () => {
    const maria = server.addAccount('maria', { mustChange: true });
    open();
    await fillSignIn('maria', maria.password);
    await fillChange('not my password', NEW);
    await waitFor(() => expect(alerts()).toContain(en.auth.currentPasswordWrong));
    expect(server.log('/auth/refresh')).toHaveLength(1); // only the one at app start
    expect(screen.getByText(en.auth.mustChangePassword)).toBeTruthy();
  });

  it('an expired temporary password returns to sign-in and says why', async () => {
    const maria = server.addAccount('maria', { mustChange: true });
    open();
    await fillSignIn('maria', maria.password);
    await screen.findByText(en.auth.mustChangePassword);
    maria.temporaryExpired = true;
    await fillChange(maria.password, NEW);
    await signInForm();
    await waitFor(() => expect(alerts()).toContain(en.auth.temporaryExpired));
  });

  it('a voluntary change keeps this session and ends the others', async () => {
    const maria = server.addAccount('maria');
    server.openSession(maria, 'Old phone');
    open('/account');
    await signInAs(maria);
    await goToAccount();
    await screen.findByText('Old phone');
    await fillChange(maria.password, NEW);
    await waitFor(() => expect(statuses()).toContain(en.auth.otherDevicesSignedOut));
    await waitFor(() => expect(server.live(maria)).toHaveLength(1));
    expect(await signedIn()).toBeTruthy();
    await tick();
    expect(screen.queryByRole('button', { name: en.auth.signIn })).toBeNull();
    for (const label of [en.auth.currentPassword, en.auth.newPassword]) {
      expect(screen.getByLabelText<HTMLInputElement>(label).value).toBe('');
    }
  });
});

// ---------------------------------------------------------------- lost password change answer

describe('P1-25 a lost password-change answer is never just a wrong password', () => {
  async function forced() {
    const maria = server.addAccount('maria', { mustChange: true });
    open();
    await fillSignIn('maria', maria.password);
    await screen.findByText(en.auth.mustChangePassword);
    return maria;
  }
  async function voluntary() {
    const maria = server.addAccount('maria');
    const view = open('/account');
    await signInAs(maria);
    await goToAccount();
    await screen.findByLabelText(en.auth.currentPassword);
    return { maria, ...view };
  }

  it('forced, change applied: the app finds out from the profile and lets the operator in', async () => {
    const maria = await forced();
    server.drop('POST /auth/change-password', { apply: true });
    await fillChange(maria.password, NEW);
    await signedIn();
    expect(page()).not.toContain(en.errors.problem.current_password_incorrect);
  });

  it('forced, nothing applied: says the outcome is unknown', async () => {
    const maria = await forced();
    server.drop('POST /auth/change-password');
    await fillChange(maria.password, NEW);
    await waitFor(() => expect(alerts()).toContain(en.auth.passwordOutcomeUnknown), {
      timeout: 4000,
    });
  });

  it.each([500, 502, 503, 504])(
    'voluntary, answered %s after applying: unknown, not a plain failure',
    async (status) => {
      const { maria } = await voluntary();
      server.intercept('POST /auth/change-password', (handle) => {
        handle();
        return { status };
      });
      await fillChange(maria.password, NEW);
      await waitFor(() => expect(alerts()).toContain(en.auth.passwordOutcomeUnknown), {
        timeout: 4000,
      });
    },
  );

  it('retries of one change carry one idempotency key and one body', async () => {
    const { maria } = await voluntary();
    server.drop('POST /auth/change-password', { apply: true });
    await fillChange(maria.password, NEW);
    await waitFor(() => expect(alerts()).toContain(en.auth.passwordOutcomeUnknown), {
      timeout: 4000,
    });
    await fillChange('maria-password-1', NEW);
    await tick(1500);
    const sent = server.calls.filter((c) => c.path === '/auth/change-password');
    expect(new Set(sent.map((c) => c.headers['Idempotency-Key'])).size).toBe(1);
    expect(new Set(sent.map((c) => JSON.stringify(c.body))).size).toBe(1);
  });

  it('after the lost answer, a later refusal mentions that the change may have gone through', async () => {
    const { maria, router } = await voluntary();
    server.drop('POST /auth/change-password', { apply: true, times: 5 });
    await fillChange(maria.password, NEW);
    await waitFor(() => expect(alerts()).toContain(en.auth.passwordOutcomeUnknown), {
      timeout: 4000,
    });
    server.intercept('POST /auth/change-password', (handle) => handle());
    // Away and back: a fresh form, so a fresh key, and the old password is now wrong.
    await act(() => router.navigate('/'));
    await act(() => router.navigate('/account'));
    await fillChange('maria-password-1', 'yet another passphrase');
    await waitFor(() => expect(alerts()).toContain(en.auth.passwordRefusedAfterUnknown));
    expect(alerts()).not.toContain(en.errors.problem.current_password_incorrect);
  });

  it('a changed form after a lost answer is a new request, not a reused idempotency key', async () => {
    const { maria } = await voluntary();
    server.drop('POST /auth/change-password', { apply: true, times: 5 });
    await fillChange(maria.password, NEW);
    await waitFor(() => expect(alerts()).toContain(en.auth.passwordOutcomeUnknown), {
      timeout: 4000,
    });
    server.intercept('POST /auth/change-password', (handle) => handle());
    // The change did happen, so the operator enters the new password as the current one.
    await fillChange(NEW, 'yet another passphrase');
    await waitFor(() => expect(maria.password).toBe('yet another passphrase'), { timeout: 3000 });
  }, 20_000);

  it('the unknown outcome is explained in Filipino too', async () => {
    localStorage.setItem('club.language', 'fil');
    const maria = server.addAccount('maria', { mustChange: true });
    server.drop('POST /auth/change-password');
    open();
    await fillSignIn('maria', maria.password, fil.auth);
    await fillChange(maria.password, NEW, NEW, fil.auth);
    await waitFor(() => expect(alerts()).toContain(fil.auth.passwordOutcomeUnknown), {
      timeout: 4000,
    });
  });
});

// ---------------------------------------------------------------- reload and revocation

describe('P1-25 a reload keeps the operator signed in; a revoked session returns to login', () => {
  it('reload restores the operator and their permissions from the cookie and /auth/me', async () => {
    const maria = server.addAccount('maria', { permissions: ['operators.view'] });
    open();
    await signInAs(maria);
    cleanup();
    server.calls.length = 0;
    const { router } = open('/account');
    await signedIn();
    expect(screen.getByRole('link', { name: en.shell.operators })).toBeTruthy();
    expect(screen.queryByRole('link', { name: en.shell.branches })).toBeNull();
    expect(router.state.location.pathname).toBe('/account');
    expect(server.log()).toContain('GET /auth/me');
    expect(server.log('/auth/login')).toHaveLength(0);
    expectNoTokenAnywhere(router);
  });

  it('the sign-in form is not flashed while the session is being restored', async () => {
    const maria = server.addAccount('maria');
    open();
    await signInAs(maria);
    cleanup();
    const held = server.hold('POST /auth/refresh');
    open();
    await tick();
    expect(screen.queryByRole('button', { name: en.auth.signIn })).toBeNull();
    await held.release();
    await signedIn();
  });

  it('a session revoked while the app was closed shows sign-in on reload', async () => {
    const maria = server.addAccount('maria');
    open();
    await signInAs(maria);
    cleanup();
    server.live(maria).forEach((s) => (s.revoked = true));
    open('/account');
    await signInForm();
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(page()).not.toContain(maria.displayName);
  });

  it.each(['focus', 'online'])('a revoked session returns to login on %s', async (event) => {
    const maria = server.addAccount('maria');
    open();
    await signInAs(maria);
    server.live(maria).forEach((s) => (s.revoked = true));
    act(() => void window.dispatchEvent(new Event(event)));
    await signInForm();
    expect(alerts()).toContain(en.auth.sessionEnded);
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('a revoked session returns to login within a minute without any action', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const maria = server.addAccount('maria');
    open();
    await signInAs(maria);
    server.live(maria).forEach((s) => (s.revoked = true));
    await act(() => vi.advanceTimersByTimeAsync(PROFILE_CHECK_MS + 100));
    expect(PROFILE_CHECK_MS).toBeLessThanOrEqual(60_000);
    await signInForm();
  });

  it('a revoked session returns to login on the next request of a screen', async () => {
    const maria = server.addAccount('maria');
    open();
    await signInAs(maria);
    server.live(maria).forEach((s) => (s.revoked = true));
    await goToAccount();
    await signInForm();
    expect(alerts()).toContain(en.auth.sessionEnded);
  });

  it.each([
    ['no connection', () => server.drop('POST /auth/refresh')],
    ['a server error', () => server.fail('POST /auth/refresh', { status: 503 })],
    ['a bare 401 from a proxy', () => server.fail('POST /auth/refresh', { status: 401 })],
  ])('%s at reload is an error to retry, not a sign-out', async (_, breakIt) => {
    const maria = server.addAccount('maria');
    open();
    await signInAs(maria);
    cleanup();
    breakIt();
    open();
    const retry = await screen.findByRole('button', { name: en.common.retry }, { timeout: 4000 });
    expect(screen.queryByRole('button', { name: en.auth.signIn })).toBeNull();
    server.intercept('POST /auth/refresh', (handle) => handle());
    await user().click(retry);
    await signedIn();
  });

  it('an expired access token is renewed silently', async () => {
    const maria = server.addAccount('maria');
    open();
    await signInAs(maria);
    server.expireAccessTokens();
    await goToAccount();
    await screen.findByText(en.auth.thisDevice);
  });
});

// ---------------------------------------------------------------- no token in storage

describe('P1-25 no token is stored in the browser or put in an address', () => {
  it('through sign-in, reload, account, refresh and sign-out, also with a branch and theme saved', async () => {
    const maria = server.addAccount('maria');
    const first = open();
    await signInAs(maria);
    expectNoTokenAnywhere(first.router);
    cleanup();
    const second = open();
    await signedIn();
    await goToAccount();
    server.expireAccessTokens();
    act(() => void window.dispatchEvent(new Event('focus')));
    await tick();
    expectNoTokenAnywhere(second.router);
    await user().click(signOutButton());
    await signInForm();
    expectNoTokenAnywhere(second.router);
    expect(
      storageWrites.map(([key]) => key).filter((k) => !/^club\.(theme|language|branch)/.test(k)),
    ).toEqual([]);
  });

  it('the forms post, so a password cannot end up in an address', async () => {
    const maria = server.addAccount('maria');
    open('/account');
    await signInForm();
    expect(document.querySelector('form')!.method).toBe('post');
    await signInAs(maria);
    await goToAccount();
    await screen.findByLabelText(en.auth.currentPassword);
    expect(document.querySelector('form')!.method).toBe('post');
  });
});

// ---------------------------------------------------------------- own sessions

describe('P1-25 the operator sees and ends their own sessions', () => {
  async function account(others: string[] = ['Old phone'], first: string = en.auth.thisDevice) {
    const maria = server.addAccount('maria');
    for (const label of others) server.openSession(maria, label);
    const view = open('/account');
    await signInAs(maria);
    await goToAccount();
    await screen.findByText(first);
    return { maria, ...view };
  }
  const row = (label: string) => screen.getByText(label).closest('li')!;
  const endRow = (label: string) => user().click(within(row(label)).getByRole('button'));

  it('lists them in the organization time zone, marks this one, and ends another', async () => {
    const { maria } = await account();
    // 16:30 UTC on 23 December is 00:30 on 24 December in Manila.
    expect(row('Old phone').textContent).toMatch(/Dec 24, 2026/);
    expect(screen.getAllByText(en.auth.thisDevice)).toHaveLength(1);
    await endRow('Old phone');
    await waitFor(() => expect(screen.queryByText('Old phone')).toBeNull());
    expect(server.live(maria)).toHaveLength(1);
    expect(statuses()).toContain(en.auth.sessionEndedOk);
    expect(await signedIn()).toBeTruthy();
  });

  it('each end button names its device', async () => {
    await account(['Old phone', 'Back office']);
    const names = ['Old phone', 'Back office'].map((l) =>
      within(row(l)).getByRole('button').getAttribute('aria-label'),
    );
    expect(names[0]).toContain('Old phone');
    expect(names[1]).toContain('Back office');
  });

  it('ending this device is a sign-out, not a delete', async () => {
    const { maria } = await account();
    const own = screen.getByText(en.auth.thisDevice).closest('li')!;
    await user().click(within(own).getByRole('button', { name: en.auth.signOut }));
    await signInForm();
    expect(server.log('DELETE')).toHaveLength(0);
    expect(server.live(maria).map((s) => s.label)).toEqual(['Old phone']);
  });

  it('a session already gone is said to be so and leaves the list', async () => {
    const { maria } = await account();
    server.live(maria).find((s) => s.label === 'Old phone')!.revoked = true;
    await endRow('Old phone');
    await waitFor(() => expect(statuses()).toContain(en.auth.sessionAlreadyEnded));
    await waitFor(() => expect(screen.queryByText('Old phone')).toBeNull());
  });

  it('a failure to end is never reported as ended', async () => {
    await account();
    server.drop('DELETE /auth/sessions/');
    await endRow('Old phone');
    await waitFor(() => expect(statuses()).toContain(en.auth.sessionEndFailed), { timeout: 4000 });
    expect(statuses()).not.toContain(en.auth.sessionEndedOk);
    expect(screen.getByText('Old phone')).toBeTruthy();
  });

  it('a long list can be read to the end', async () => {
    server.pageSize = 2;
    await account(['one', 'two', 'three', 'four'], 'one');
    const who = user();
    for (let i = 0; i < 4; i += 1) {
      const more = screen.queryByRole('button', { name: en.common.loadMore });
      if (!more) break;
      await who.click(more);
      await tick();
    }
    for (const label of ['one', 'two', 'three', 'four'])
      expect(screen.getByText(label)).toBeTruthy();
    expect(screen.getByText(en.auth.thisDevice)).toBeTruthy();
  });
});

// ---------------------------------------------------------------- sign-out

describe('P1-25 sign-out', () => {
  async function arranged() {
    const maria = server.addAccount('maria');
    const view = open();
    await signInAs(maria);
    server.calls.length = 0;
    return { maria, ...view };
  }

  it('refreshes first when the access token has expired, and ends the server session', async () => {
    const { maria } = await arranged();
    server.expireAccessTokens();
    await user().click(signOutButton());
    await signInForm();
    expect(server.log().slice(0, 2)).toEqual(['POST /auth/refresh', 'POST /auth/logout']);
    expect(server.live(maria)).toHaveLength(0);
    expect(statuses()).toContain(en.auth.signedOut);
  });

  it('one 401 from logout is not taken as signed out: it refreshes and tries again', async () => {
    const { maria } = await arranged();
    server.fail('POST /auth/logout', problem(401, 'unauthenticated'), 1);
    await user().click(signOutButton());
    await signInForm();
    expect(server.log('/auth/logout')).toHaveLength(2);
    expect(server.live(maria)).toHaveLength(0);
    expect(statuses()).toContain(en.auth.signedOut);
  });

  it.each([
    ['refresh has no connection', () => server.drop('POST /auth/refresh')],
    ['refresh fails with 503', () => server.fail('POST /auth/refresh', { status: 503 })],
    ['logout has no connection', () => server.drop('POST /auth/logout')],
    ['logout fails with 500', () => server.fail('POST /auth/logout', { status: 500 })],
  ])('when %s the operator stays signed in and is told', async (_, breakIt) => {
    const { maria } = await arranged();
    breakIt();
    await user().click(signOutButton());
    await waitFor(() => expect(alerts()).toContain(en.auth.signOutFailed), { timeout: 4000 });
    expect(screen.getByRole('link', { name: en.auth.account })).toBeTruthy();
    expect(server.live(maria)).toHaveLength(1);
    expect(page()).not.toContain(en.auth.signedOut);
  });

  it.each([
    ['en', en],
    ['fil', fil],
  ] as const)('an unconfirmed sign-out is explained in %s', async (language, strings) => {
    localStorage.setItem('club.language', language);
    const maria = server.addAccount('maria');
    open();
    await fillSignIn('maria', maria.password, strings.auth);
    await screen.findByRole('link', { name: strings.auth.account });
    server.fail('POST /auth/logout', problem(401, 'unauthenticated'));
    await user().click(screen.getAllByRole('button', { name: strings.auth.signOut })[0]!);
    await screen.findByRole('button', { name: strings.auth.signIn });
    expect(alerts()).toContain(strings.auth.signOutUnconfirmed);
    expect(page()).not.toContain(strings.auth.signedOut);
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(page()).not.toContain(maria.displayName);
  });

  it.each([
    ['the refresh after it gets no answer', () => server.drop('POST /auth/refresh')],
    ['the second logout gets no answer', () => server.drop('POST /auth/logout')],
  ])('after a 401 from logout, when %s the sign-out is unconfirmed', async (_, breakIt) => {
    await arranged();
    server.intercept(
      'POST /auth/logout',
      () => {
        breakIt();
        return problem(401, 'unauthenticated');
      },
      1,
    );
    await user().click(signOutButton());
    await signInForm();
    await waitFor(() => expect(alerts()).toContain(en.auth.signOutUnconfirmed));
  });

  it('a double press signs out once', async () => {
    await arranged();
    const who = user();
    await who.dblClick(signOutButton());
    await signInForm();
    expect(server.log('/auth/logout')).toHaveLength(1);
  });

  it('the next operator starts after the server session of the first has ended', async () => {
    const { maria, router } = await arranged();
    const juan = server.addAccount('juan');
    await user().click(signOutButton());
    await signInAs(juan);
    const log = server.log();
    expect(log.indexOf('POST /auth/logout')).toBeLessThan(log.indexOf('POST /auth/login'));
    expect(server.live(maria)).toHaveLength(0);
    expectNoTokenAnywhere(router);
  });

  it('a sign-in asked over a live session signs that one out first', async () => {
    const { maria, auth } = await arranged();
    const juan = server.addAccount('juan');
    await act(() => auth.login({ username: 'juan', password: juan.password }));
    const log = server.log();
    expect(log.indexOf('POST /auth/logout')).toBeGreaterThanOrEqual(0);
    expect(log.indexOf('POST /auth/logout')).toBeLessThan(log.indexOf('POST /auth/login'));
    expect(server.live(maria)).toHaveLength(0);
  });

  it('when that sign-out fails, the second operator is not signed in on top', async () => {
    const { auth } = await arranged();
    const juan = server.addAccount('juan');
    server.drop('POST /auth/logout');
    await act(() =>
      auth.login({ username: 'juan', password: juan.password }).catch(() => undefined),
    );
    expect(server.log('/auth/login')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- operator change

describe('P1-25 late answers and cached data do not cross operators', () => {
  async function twoOperators() {
    const maria = server.addAccount('maria');
    const juan = server.addAccount('juan');
    server.openSession(maria, 'Maria phone');
    const view = open('/account');
    await signInAs(maria);
    await goToAccount();
    return { maria, juan, ...view };
  }
  async function switchTo(juan: Account) {
    await user().click(signOutButton());
    await signInAs(juan);
    await goToAccount();
  }
  const expectNothingOfMaria = () => {
    expect(page()).not.toContain('Maria phone');
    expect(page()).not.toContain('Name maria');
  };

  it('the cached list of the first operator is not shown to the second, even while loading', async () => {
    const { juan } = await twoOperators();
    await screen.findByText('Maria phone');
    await user().click(signOutButton());
    await signInForm();
    expectNothingOfMaria();
    const held = server.hold('GET /auth/sessions');
    await signInAs(juan);
    await goToAccount();
    await tick();
    expectNothingOfMaria();
    await held.release();
    await screen.findByText(en.auth.thisDevice);
    expectNothingOfMaria();
  });

  it('a late session list is not shown', async () => {
    const held = server.hold('GET /auth/sessions');
    const { juan } = await twoOperators();
    await waitFor(() => expect(held.arrived()).toBe(1));
    await user().click(signOutButton());
    await signInForm();
    await held.release();
    expectNothingOfMaria();
    await signInAs(juan);
    await goToAccount();
    await screen.findByText(en.auth.thisDevice);
    expectNothingOfMaria();
  });

  it('a late profile does not bring the first operator back', async () => {
    const { juan } = await twoOperators();
    const held = server.hold('GET /auth/me');
    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(held.arrived()).toBe(1));
    server.intercept('GET /auth/me', (handle) => handle());
    await switchTo(juan);
    await held.release();
    expectNothingOfMaria();
    expect(page()).toContain('Name juan');
  });

  it.each([
    ['refusal', problem(403, 'current_password_incorrect')],
    ['success', { status: 204 }],
    ['server error', { status: 500 }],
  ])('a late password-change %s is not shown to the next operator', async (_, answer) => {
    const { maria, juan } = await twoOperators();
    let release!: () => void;
    server.intercept('POST /auth/change-password', async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return answer;
    });
    await fillChange(maria.password, NEW);
    await waitFor(() => expect(release).toBeTypeOf('function'));
    await switchTo(juan);
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 700));
    });
    for (const text of [
      en.auth.currentPasswordWrong,
      en.auth.otherDevicesSignedOut,
      en.auth.passwordOutcomeUnknown,
      en.auth.passwordRefusedAfterUnknown,
    ]) {
      expect(page()).not.toContain(text);
    }
    expect(page()).toContain('Name juan');
  });

  it('a late "device signed out" answer is not announced to the next operator', async () => {
    const { juan } = await twoOperators();
    await screen.findByText('Maria phone');
    const held = server.hold('DELETE /auth/sessions/');
    await user().click(within(screen.getByText('Maria phone').closest('li')!).getByRole('button'));
    await waitFor(() => expect(held.arrived()).toBe(1));
    await switchTo(juan);
    await held.release();
    expect(page()).not.toContain(en.auth.sessionEndedOk);
    expectNothingOfMaria();
  });

  it('another tab signing in another operator replaces this one and its cache', async () => {
    const { juan } = await twoOperators();
    await screen.findByText('Maria phone');
    const other = newStore();
    await act(() => other.client.session.signIn({ username: 'juan', password: juan.password }));
    await waitFor(() => expect(page()).toContain('Name juan'));
    await tick();
    expectNothingOfMaria();
  });

  it('another tab signing out signs this one out and clears what it showed', async () => {
    await twoOperators();
    await screen.findByText('Maria phone');
    const other = newStore();
    await act(async () => {
      await other.start();
      await other.logout();
    });
    await signInForm();
    expectNothingOfMaria();
    expect(alerts()).toContain(en.auth.endedInAnotherTab);
  });
});

// ---------------------------------------------------------------- accessibility

describe('P1-25 accessibility and announcements', () => {
  it('sign-in, its errors and the lockout pass an automated check', async () => {
    open();
    await signInForm();
    await expectAccessible();
    await user().click(button(en.auth.signIn));
    await expectAccessible();
    server.fail('POST /auth/login', problem(429, 'rate_limited', { 'Retry-After': '30' }));
    await fillSignIn('maria', 'some password');
    await waitFor(() => expect(alerts()).toContain('30 s'));
    await expectAccessible();
  });

  it('the forced change and its errors pass', async () => {
    const maria = server.addAccount('maria', { mustChange: true });
    open();
    await fillSignIn('maria', maria.password);
    await screen.findByText(en.auth.mustChangePassword);
    await expectAccessible();
    await fillChange(maria.password, 'short');
    await expectAccessible();
  });

  it('the account page and the notices pass', async () => {
    const maria = server.addAccount('maria');
    server.openSession(maria, 'Old phone');
    open('/account');
    await signInAs(maria);
    await goToAccount();
    await screen.findByText('Old phone');
    await expectAccessible();
    server.fail('POST /auth/logout', problem(401, 'unauthenticated'));
    await user().click(signOutButton());
    await signInForm();
    await expectAccessible();
  });

  it('a message appears inside a live region that was already on the page', async () => {
    server.addAccount('maria');
    open();
    await signInForm();
    const before = screen.getAllByRole('alert');
    await fillSignIn('maria', 'wrong password');
    await waitFor(() => expect(alerts()).toContain(en.errors.problem.invalid_credentials));
    expect(before.some((n) => n.textContent === en.errors.problem.invalid_credentials)).toBe(true);
  });

  it('the sign-out outcome appears inside a live region that survived the change of screen', async () => {
    const maria = server.addAccount('maria');
    open();
    await signInAs(maria);
    const before = screen.getAllByRole('status');
    await user().click(signOutButton());
    await signInForm();
    expect(before.some((n) => n.isConnected && n.textContent?.includes(en.auth.signedOut))).toBe(
      true,
    );
  });

  it('after signing in the content has focus, and after signing out the username', async () => {
    const maria = server.addAccount('maria');
    open();
    await signInAs(maria);
    await waitFor(() => expect(document.activeElement?.id).toBe('content'));
    await user().click(signOutButton());
    await signInForm();
    expect(document.activeElement).toBe(screen.getByLabelText(en.auth.username));
  });
});
