/**
 * P1-26 acceptance tests: operator screens. Written from docs/PLAN.md, the contract
 * (packages/contracts) and ADR 0017. The real App, AuthStore and api-client run; only the network
 * is a fake server that follows the contract.
 */
import type { FetchLike } from '@club/api-client';
import {
  formatDateTime,
  PERMISSION_KEYS,
  resources,
  type components,
  type PermissionKey,
} from '@club/ui-shared';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/app/App';
import { routes } from '../src/app/routes';
import { createWebClient } from '../src/auth/client';
import { AuthStore } from '../src/auth/store';

type Operator = components['schemas']['Operator'];
type PermissionSet = components['schemas']['PermissionSet'];
type Branch = components['schemas']['Branch'];
type Grant = components['schemas']['PermissionGrant'];

const { en, fil } = resources;
const ops = en.operators;
const fill = (text: string, values: Record<string, string>) =>
  text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key] ?? '');

// ---------------------------------------------------------------- fake server, per the contract

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BEN = uuid(2);
const ANA = uuid(1);
const CASHIER = uuid(11);
const OWNER = uuid(12);
const HELPER = uuid(13);
const PEOPLE = uuid(14);
const MNL = uuid(21);
const CEB = uuid(22);
const OLD = uuid(23);

const grants = (...keys: PermissionKey[]): Grant[] =>
  keys.map((permission) => ({ permission, allBranches: true }));
const everything = grants(...PERMISSION_KEYS);

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}
interface Answer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** A deadline relative to now, so that no test depends on the date it runs on. */
const hoursFromNow = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

const problem = (status: number, code: string, extra: object = {}): Answer => ({
  status,
  body: { type: 'about:blank', title: code, status, code, ...extra },
});

class FakeServer {
  calls: Call[] = [];
  operators: Operator[] = [];
  sets: PermissionSet[] = [];
  branches: Branch[] = [];
  me: { id: string; username: string; permissions: Grant[]; branches: Branch[] };
  pageSize = 200;
  signedIn = true;
  #tokens = 0;
  #session = 's1';
  #idempotent = new Map<string, { body: string; answer: Answer }>();
  #rules: { line: string; times: number; run: (apply: () => Answer) => Promise<Answer> }[] = [];

  constructor(permissions: Grant[] = everything) {
    this.branches = [
      { id: MNL, code: 'MNL', name: 'Manila', status: 'active', version: 1 },
      { id: CEB, code: 'CEB', name: 'Cebu', status: 'active', version: 1 },
      { id: OLD, code: 'OLD', name: 'Old Town', status: 'archived', version: 2 },
    ];
    this.sets = [
      { id: CASHIER, name: 'Cashier', permissions: ['branches.view'], version: 1 },
      { id: OWNER, name: 'Owner', systemKey: 'owner', permissions: [], version: 1 },
      { id: HELPER, name: 'Helper', permissions: [], version: 1 },
      { id: PEOPLE, name: 'People', permissions: ['operators.view'], version: 1 },
    ];
    this.operators = [
      this.make(ANA, 'ana', 'Ana', [{ permissionSetId: OWNER }]),
      this.make(BEN, 'ben', 'Ben', [{ permissionSetId: CASHIER, branchId: MNL }]),
    ];
    this.me = { id: ANA, username: 'ana', permissions, branches: [] };
  }

  make(
    id: string,
    username: string,
    displayName: string,
    assignments: { permissionSetId: string; branchId?: string }[] = [],
  ): Operator {
    return {
      id,
      username,
      displayName,
      status: 'active',
      mustChangePassword: false,
      assignments: assignments.map((a, i) => ({ id: uuid(900 + i), ...a })),
      version: 1,
    };
  }

  get ben() {
    return this.operators.find((o) => o.id === BEN)!;
  }
  change(id: string, over: Partial<Operator>) {
    // As the server does: with a deadline it says, by its own clock, whether it has passed.
    const expiry = over.mustChangeBy
      ? { mustChangeExpired: Date.parse(over.mustChangeBy) <= Date.now() }
      : {};
    this.operators = this.operators.map((o) =>
      o.id === id ? { ...o, ...over, ...expiry, version: o.version + 1 } : o,
    );
    return this.operators.find((o) => o.id === id)!;
  }

  /** "METHOD /path" prefix match. */
  sent(line: string): Call[] {
    return this.calls.filter((c) => `${c.method} ${c.path}` === line);
  }
  writes(): Call[] {
    return this.calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/auth/'));
  }

  fail(line: string, answer: Answer, times = Infinity) {
    this.#rules.unshift({ line, times, run: () => Promise.resolve(answer) });
  }
  /** The request is lost. With `apply` the server did the work first. */
  drop(line: string, { apply = false, times = Infinity } = {}) {
    this.#rules.unshift({
      line,
      times,
      run: (work) => {
        if (apply) work();
        return Promise.reject(new TypeError('Failed to fetch'));
      },
    });
  }
  hold(line: string) {
    const gates: (() => void)[] = [];
    this.#rules.unshift({
      line,
      times: Infinity,
      run: async (work) => {
        const answer = work();
        await new Promise<void>((resolve) => gates.push(resolve));
        return answer;
      },
    });
    return {
      arrived: () => gates.length,
      release: async () => {
        this.#rules = this.#rules.filter((r) => r.line !== line);
        await act(async () => {
          gates.splice(0).forEach((open) => open());
          await new Promise((resolve) => setTimeout(resolve, 30));
        });
      },
    };
  }

  readonly fetch: FetchLike = async (url, init) => {
    const address = new URL(url, 'http://localhost');
    const call: Call = {
      method: init.method,
      path: address.pathname.replace('/api/v1', ''),
      query: address.searchParams,
      url,
      headers: init.headers,
      body:
        init.body === undefined ? undefined : (JSON.parse(init.body) as Record<string, unknown>),
    };
    this.calls.push(call);
    const line = `${call.method} ${call.path}`;
    const rule = this.#rules.find((r) => r.line === line && r.times > 0);
    let answer: Answer;
    if (rule) {
      rule.times -= 1;
      answer = await rule.run(() => this.#handle(call));
    } else {
      answer = this.#handle(call);
    }
    return {
      status: answer.status,
      headers: { get: (name: string) => answer.headers?.[name] ?? null },
      text: () => Promise.resolve(answer.body === undefined ? '' : JSON.stringify(answer.body)),
    };
  };

  #page(items: unknown[], query: URLSearchParams): Answer {
    const from = Number(query.get('cursor') ?? 0);
    const to = from + Math.min(this.pageSize, Number(query.get('limit') ?? 50));
    return {
      status: 200,
      body: {
        items: items.slice(from, to),
        page: to < items.length ? { nextCursor: String(to) } : {},
      },
    };
  }

  #token() {
    this.#tokens += 1;
    const token = `h.${btoa(JSON.stringify({ sid: this.#session, n: this.#tokens }))}.s`;
    return { accessToken: token, accessTokenExpiresAt: '2030-01-01T00:00:00Z' };
  }

  #profile() {
    return {
      id: this.me.id,
      username: this.me.username,
      displayName: this.me.username === 'ana' ? 'Ana' : this.me.username,
      mustChangePassword: false,
      sessionId: this.#session,
      organization: {
        name: 'Club',
        currency: 'PHP',
        timeZone: 'Asia/Manila',
        defaultLocale: 'en-PH',
      },
      branches: this.me.branches,
      permissions: this.me.permissions,
    };
  }

  #may(permission: PermissionKey) {
    return this.me.permissions.some(
      (g) => g.permission === permission && (g.allBranches || permission === 'branches.view'),
    );
  }

  #handle(call: Call): Answer {
    const line = `${call.method} ${call.path}`;
    if (line === 'POST /auth/refresh') {
      return this.signedIn
        ? { status: 200, body: this.#token() }
        : problem(401, 'refresh_token_invalid');
    }
    if (line === 'POST /auth/login') {
      this.signedIn = true;
      this.#session = `s${++this.#tokens}`;
      return { status: 200, body: { ...this.#token(), operator: this.#profile() } };
    }
    if (line === 'POST /auth/logout') {
      this.signedIn = false;
      return { status: 204 };
    }
    if (!this.signedIn) return problem(401, 'unauthenticated');
    if (line === 'GET /auth/me') return { status: 200, body: this.#profile() };

    const idempotent =
      call.method === 'POST' &&
      (call.path === '/operators' || /\/(reset-password|disable|enable)$/.test(call.path));
    if (idempotent) {
      const key = call.headers['Idempotency-Key'];
      if (!key) return problem(400, 'idempotency_key_missing');
      const scope = `${call.path}:${key}`;
      const seen = this.#idempotent.get(scope);
      const body = JSON.stringify(call.body);
      if (seen) return seen.body === body ? seen.answer : problem(422, 'idempotency_key_reused');
      const answer = this.#route(call);
      if (answer.status < 300) this.#idempotent.set(scope, { body, answer });
      return answer;
    }
    return this.#route(call);
  }

  #route(call: Call): Answer {
    const { method, path, query, body } = call;
    const need = (permission: PermissionKey) =>
      this.#may(permission) ? undefined : problem(403, 'forbidden');

    if (path === '/permission-sets' && method === 'GET') {
      return need('operators.view') ?? this.#page(this.sets, query);
    }
    if (path === '/branches' && method === 'GET') {
      return need('branches.view') ?? this.#page(this.branches, query);
    }
    if (path === '/operators' && method === 'GET') {
      const q = (query.get('q') ?? '').toLowerCase();
      const status = query.get('status');
      return (
        need('operators.view') ??
        this.#page(
          this.operators.filter(
            (o) =>
              (!status || o.status === status) &&
              (o.username.startsWith(q) || o.displayName.toLowerCase().startsWith(q)),
          ),
          query,
        )
      );
    }
    if (path === '/operators' && method === 'POST') {
      const denied = need('operators.manage');
      if (denied) return denied;
      const username = String(body!.username);
      if (this.operators.some((o) => o.username.toLowerCase() === username.toLowerCase())) {
        return problem(409, 'username_taken');
      }
      const created: Operator = {
        ...this.make(uuid(100 + this.operators.length), username, String(body!.displayName)),
        mustChangePassword: true,
        mustChangeBy: hoursFromNow(72),
      };
      this.operators.push(created);
      return { status: 201, body: created };
    }

    const match = /^\/operators\/([^/]+)(\/[\w-]+)?$/.exec(path);
    if (!match) return problem(404, 'not_found');
    const [, id, action = ''] = match;
    const target = this.operators.find((o) => o.id === id);
    const denied = need(method === 'GET' ? 'operators.view' : 'operators.manage');
    if (denied) return denied;
    if (!target) return problem(404, 'not_found');
    if (method === 'GET' && action === '') return { status: 200, body: target };
    if (method === 'DELETE' && action === '/sessions') return { status: 204 };
    if (target.id === this.me.id && action !== '') return problem(403, 'cannot_modify_self');
    if (body!.version !== target.version) return problem(409, 'stale_version');
    if (method === 'PATCH') {
      return { status: 200, body: this.change(id!, { displayName: String(body!.displayName) }) };
    }
    if (action === '/disable' || action === '/enable') {
      const status = action === '/disable' ? 'disabled' : 'active';
      if (target.status === status) {
        return problem(
          409,
          status === 'disabled' ? 'operator_already_disabled' : 'operator_not_disabled',
        );
      }
      return { status: 200, body: this.change(id!, { status }) };
    }
    if (action === '/reset-password') {
      return {
        status: 200,
        body: this.change(id!, {
          mustChangePassword: true,
          mustChangeBy: hoursFromNow(72),
        }),
      };
    }
    if (action === '/assignments' && method === 'PUT') {
      const list = body!.assignments as { permissionSetId: string; branchId?: string }[];
      return {
        status: 200,
        body: this.change(id!, {
          assignments: list.map((a, i) => ({ id: uuid(950 + i), ...a })),
        }),
      };
    }
    return problem(404, 'not_found');
  }
}

// ---------------------------------------------------------------- harness

let logged: unknown[][];
let stored: string[];

beforeEach(() => {
  logged = [];
  stored = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args));
  }
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its own `this`
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    stored.push(`${key}=${value}`);
    setItem.call(this, key, value);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

function open(server: FakeServer, path: string) {
  const auth = new AuthStore(
    createWebClient({ fetch: server.fetch, auth: { platform: 'web', lock: (work) => work() } }),
  );
  void auth.start();
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<App router={router} auth={auth} />);
  return { auth, router, user: userEvent.setup() };
}

const button = (name: string | RegExp) => screen.findByRole('button', { name });
const noButton = (name: string | RegExp) =>
  expect(screen.queryByRole('button', { name })).toBeNull();
const input = (label: string) => screen.findByLabelText(label, { selector: 'input' });
/** A caller with branches of their own also has a branch switcher labelled "Branch". */
const select = async (label: string, area?: string) =>
  within(area ? await screen.findByRole('region', { name: area }) : document.body).findByLabelText(
    label,
    { selector: 'select' },
  );
const text = (value: string | RegExp) =>
  screen.findAllByText(value, {}, { timeout: 4000 }).then((found) => found[0]!);
const dialog = async () => within(await screen.findByRole('dialog'));
const noDialog = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
const heading = (name: string) => screen.findByRole('heading', { level: 1, name });
const tick = (ms = 60) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const focusWindow = async () => {
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('visibilitychange'));
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
};
const page = () => document.body.textContent ?? '';
const removeButton = (set: string, branch: string, strings = ops) =>
  button(fill(strings.removeNamed, { set, branch }));
const keys = (server: FakeServer, line: string) =>
  server.sent(line).map((c) => c.headers['Idempotency-Key']);
const BEN_PATH = `/operators/${BEN}`;
const PUT = `PUT /operators/${BEN}/assignments`;
const PATCH = `PATCH /operators/${BEN}`;
const DISABLE = `POST /operators/${BEN}/disable`;
const RESET = `POST /operators/${BEN}/reset-password`;
const SIGNOUT = `DELETE /operators/${BEN}/sessions`;

async function expectAccessible() {
  const result = await axe.run(document.documentElement, {
    rules: { 'color-contrast': { enabled: false } },
  });
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual(
    [],
  );
}

function expectSecretNowhere(secret: string, app: ReturnType<typeof open>, server: FakeServer) {
  const client = app.auth.getSnapshot().queryClient;
  const places = {
    storage: [...stored, JSON.stringify(localStorage), JSON.stringify(sessionStorage)].join(),
    cookie: document.cookie,
    address: window.location.href + JSON.stringify(window.history.state),
    router: JSON.stringify(app.router.state.location),
    console: logged.map((args) => args.map(String).join(' ')).join('\n'),
    urls: server.calls.map((c) => c.url).join(),
    queryCache: JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map((q) => [q.queryKey, q.state.data, q.state.error]),
    ),
    mutationCache: JSON.stringify(
      client
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
    ),
    page: document.documentElement.outerHTML,
  };
  for (const [place, content] of Object.entries(places)) {
    expect(content, `password in ${place}`).not.toContain(secret);
  }
}

// ---------------------------------------------------------------- list

describe('P1-26 list', () => {
  it('shows display name, username and status, and links to the operator', async () => {
    const server = new FakeServer();
    server.change(BEN, { status: 'disabled' });
    const { user, router } = open(server, '/operators');
    const link = await screen.findByRole('link', { name: /Ben/ });
    expect(link.textContent).toContain('ben');
    expect(link.textContent).toContain(ops.disabled);
    await user.click(link);
    expect(await heading('Ben')).toBeTruthy();
    expect(router.state.location.pathname).toBe(BEN_PATH);
  });

  it('follows the page cursor without showing anyone twice', async () => {
    const server = new FakeServer();
    server.pageSize = 2;
    server.operators.push(server.make(uuid(3), 'cora', 'Cora'));
    const { user } = open(server, '/operators');
    await screen.findByRole('link', { name: /Ben/ });
    expect(screen.queryByRole('link', { name: /Cora/ })).toBeNull();
    await user.click(await button(en.common.loadMore));
    await screen.findByRole('link', { name: /Cora/ });
    expect(screen.getAllByRole('link', { name: /Ben/ })).toHaveLength(1);
    noButton(en.common.loadMore);
  });

  it('sends the search and the status filter, and no empty parameters', async () => {
    const server = new FakeServer();
    const { user } = open(server, '/operators');
    await screen.findByRole('link', { name: /Ben/ });
    const first = server.sent('GET /operators')[0]!.query;
    expect(first.has('q')).toBe(false);
    expect(first.has('status')).toBe(false);
    await user.type(await input(en.common.search), '  zz  {Enter}');
    await text(en.common.noResults);
    expect(server.sent('GET /operators').at(-1)!.query.get('q')).toBe('zz');
    await user.selectOptions(await select(en.common.status), 'disabled');
    await waitFor(() =>
      expect(server.sent('GET /operators').at(-1)!.query.get('status')).toBe('disabled'),
    );
  });

  it('with no connection says so and can try again', async () => {
    const server = new FakeServer();
    server.drop('GET /operators', { times: 3 });
    const { user } = open(server, '/operators');
    await text(en.shell.offlineTitle);
    await user.click(await button(en.common.retry));
    expect(await screen.findByRole('link', { name: /Ben/ })).toBeTruthy();
  });

  it('shows when the temporary password runs out, in the organization time zone', async () => {
    const server = new FakeServer();
    // Far ahead, and late enough in UTC to be the next day in Manila.
    const deadline = '2099-12-26T16:30:00Z';
    server.change(BEN, { mustChangePassword: true, mustChangeBy: deadline });
    open(server, BEN_PATH);
    const time = formatDateTime(deadline, { language: 'en', timeZone: 'Asia/Manila' });
    expect(time).toContain('27');
    expect(await text(fill(ops.temporaryUntil, { time }))).toBeTruthy();
    expect(page()).not.toContain(ops.resetNeeded);
  });

  it.each([
    ['active', 'en'],
    ['disabled', 'en'],
    ['active', 'fil'],
  ] as const)(
    'a past deadline (%s, %s) says a reset is needed and shows no time',
    async (status, language) => {
      localStorage.setItem('club.language', language);
      const strings = resources[language].operators;
      const server = new FakeServer();
      const deadline = hoursFromNow(-1);
      server.change(BEN, { status, mustChangePassword: true, mustChangeBy: deadline });
      open(server, BEN_PATH);
      expect(await text(strings.resetNeeded)).toBeTruthy();
      const time = formatDateTime(deadline, { language, timeZone: 'Asia/Manila' });
      expect(page()).not.toContain(time);
      expect(page()).not.toContain(fill(strings.temporaryUntil, { time }));
    },
  );
});

// ---------------------------------------------------------------- create

const SECRET = 'Zq9-temporary-secret';

async function fillNew(user: ReturnType<typeof open>['user'], username = 'cora') {
  await user.type(await input(ops.displayName), 'Cora');
  await user.type(await input(ops.username), username);
  await user.type(await input(ops.temporaryPassword), SECRET);
}

describe('P1-26 create', () => {
  it('sends exactly the contract fields with an idempotency key, then shows the operator', async () => {
    const server = new FakeServer();
    const app = open(server, '/operators');
    await app.user.click(await screen.findByRole('link', { name: ops.add }));
    await fillNew(app.user);
    await app.user.click(await button(en.common.create));
    await heading('Cora');
    await text(ops.created);
    const [call] = server.sent('POST /operators');
    expect(call!.body).toEqual({
      username: 'cora',
      displayName: 'Cora',
      temporaryPassword: SECRET,
    });
    expect(call!.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    await tick();
    expectSecretNowhere(SECRET, app, server);
  });

  it('after a lost answer the same input reuses the key and creates one operator', async () => {
    const server = new FakeServer();
    server.drop('POST /operators', { apply: true, times: 3 });
    const app = open(server, '/operators/new');
    await fillNew(app.user);
    await app.user.click(await button(en.common.create));
    await text(ops.retrySafe);
    expectSecretInFieldOnly();
    await app.user.click(await button(en.common.create));
    await heading('Cora');
    expect(new Set(keys(server, 'POST /operators')).size).toBe(1);
    expect(server.operators.filter((o) => o.username === 'cora')).toHaveLength(1);

    function expectSecretInFieldOnly() {
      expect(JSON.stringify(localStorage) + JSON.stringify(sessionStorage)).not.toContain(SECRET);
      expect(logged.map(String).join()).not.toContain(SECRET);
    }
  });

  it.each([
    ['display name', ops.displayName],
    ['username', ops.username],
    ['temporary password', ops.temporaryPassword],
  ])('a changed %s after a lost answer gets a new key', async (_, label) => {
    const server = new FakeServer();
    server.drop('POST /operators', { times: 3 });
    const { user } = open(server, '/operators/new');
    await fillNew(user);
    await user.click(await button(en.common.create));
    await text(ops.retrySafe);
    await user.type(await input(label), '2');
    await user.click(await button(en.common.create));
    await waitFor(() => expect(server.sent('POST /operators')).toHaveLength(4));
    const sent = keys(server, 'POST /operators');
    expect(sent[3]).not.toBe(sent[0]);
  });

  it('a taken username is said at the field and everything typed stays', async () => {
    const server = new FakeServer();
    const { user } = open(server, '/operators/new');
    await fillNew(user, 'BEN');
    await user.click(await button(en.common.create));
    await text(en.errors.problem.username_taken);
    const field = await input(ops.username);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field).toHaveProperty('value', 'BEN');
    expect(await input(ops.temporaryPassword)).toHaveProperty('value', SECRET);
    await expectAccessible();
  });

  it('shows the server reason for refusing the password at the password field', async () => {
    const server = new FakeServer();
    server.fail(
      'POST /operators',
      problem(400, 'validation_failed', {
        errors: [{ pointer: '/temporaryPassword', code: 'password_too_weak' }],
      }),
    );
    const { user } = open(server, '/operators/new');
    await fillNew(user);
    await user.click(await button(en.common.create));
    await text(en.errors.field.password_too_weak);
    expect((await input(ops.temporaryPassword)).getAttribute('aria-invalid')).toBe('true');
  });

  it('a double submit creates once', async () => {
    const server = new FakeServer();
    const held = server.hold('POST /operators');
    const { user } = open(server, '/operators/new');
    await fillNew(user);
    await user.type(await input(ops.temporaryPassword), '{Enter}{Enter}{Enter}');
    await held.release();
    await heading('Cora');
    expect(server.sent('POST /operators')).toHaveLength(1);
  });

  it('asks the server nothing for an invalid form', async () => {
    const server = new FakeServer();
    const { user } = open(server, '/operators/new');
    await user.type(await input(ops.username), 'a b');
    await user.type(await input(ops.temporaryPassword), 'short');
    await user.click(await button(en.common.create));
    await tick();
    expect(server.writes()).toEqual([]);
    expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(3);
  });
});

// ---------------------------------------------------------------- edit

describe('P1-26 edit', () => {
  it('sends only the version and the new name', async () => {
    const server = new FakeServer();
    const { user } = open(server, BEN_PATH);
    const name = await input(ops.displayName);
    await user.clear(name);
    await user.type(name, 'Benjie');
    await user.click(await button(ops.saveName));
    await text(ops.renamed);
    expect(server.sent(PATCH).map((c) => c.body)).toEqual([{ version: 1, displayName: 'Benjie' }]);
    await heading('Benjie');
  });

  it('409 keeps the typed name, sends nothing until reloaded, then sends the new version', async () => {
    const server = new FakeServer();
    const { user } = open(server, BEN_PATH);
    const name = await input(ops.displayName);
    server.change(BEN, { displayName: 'Benedict' });
    await user.clear(name);
    await user.type(name, 'Benjie');
    await user.click(await button(ops.saveName));
    await text(en.common.staleTitle);
    await user.click(await button(ops.saveName));
    expect(server.sent(PATCH)).toHaveLength(1);
    await expectAccessible();
    await user.click(await button(en.common.reload));
    await text(fill(ops.currentName, { name: 'Benedict' }));
    expect(name).toHaveProperty('value', 'Benjie');
    await user.click(await button(ops.saveName));
    await text(ops.renamed);
    expect(server.sent(PATCH)[1]!.body).toEqual({ version: 2, displayName: 'Benjie' });
  });

  it('a rename by someone else found in the background also keeps the typing and offers a reload', async () => {
    const server = new FakeServer();
    const { user } = open(server, BEN_PATH);
    const name = await input(ops.displayName);
    await user.clear(name);
    await user.type(name, 'Benjie');
    server.change(BEN, { displayName: 'Benedict' });
    await focusWindow();
    await text(en.common.staleTitle);
    expect(name).toHaveProperty('value', 'Benjie');
    expect(server.sent(PATCH)).toEqual([]);
  });

  it('a lost answer to a rename does not claim success or failure', async () => {
    const server = new FakeServer();
    server.drop(PATCH, { apply: true });
    const { user } = open(server, BEN_PATH);
    const name = await input(ops.displayName);
    await user.type(name, 'x');
    await user.click(await button(ops.saveName));
    await text(ops.outcomeUnknown);
    expect(server.sent(PATCH)).toHaveLength(1);
    expect(name).toHaveProperty('value', 'Benx');
  });
});

// ---------------------------------------------------------------- disable, enable

describe('P1-26 disable and enable', () => {
  it('asks first and needs a reason; cancel and Escape send nothing', async () => {
    const server = new FakeServer();
    const { user } = open(server, BEN_PATH);
    await user.click(await button(ops.disable));
    let box = await dialog();
    expect(box.getByText(fill(ops.disableConfirm, { name: 'Ben' }))).toBeTruthy();
    await expectAccessible();
    await user.click(box.getByRole('button', { name: en.common.cancel }));
    await noDialog();
    await user.click(await button(ops.disable));
    await user.keyboard('{Escape}');
    await noDialog();
    await user.click(await button(ops.disable));
    box = await dialog();
    await user.click(box.getByRole('button', { name: ops.disable }));
    expect(box.getByLabelText(en.common.reason).getAttribute('aria-invalid')).toBe('true');
    expect(server.writes()).toEqual([]);
  });

  it('disables with version, reason and a key, then offers enable', async () => {
    const server = new FakeServer();
    const { user } = open(server, BEN_PATH);
    await user.click(await button(ops.disable));
    const box = await dialog();
    await user.type(box.getByLabelText(en.common.reason), 'left');
    await user.click(box.getByRole('button', { name: ops.disable }));
    await noDialog();
    await text(ops.disabledDone);
    expect(server.sent(DISABLE)[0]!.body).toEqual({ version: 1, reason: 'left' });
    expect(keys(server, DISABLE)[0]).toBeTruthy();
    await user.click(await button(ops.enable));
    const again = await dialog();
    await user.type(again.getByLabelText(en.common.reason), 'back');
    await user.click(again.getByRole('button', { name: ops.enable }));
    await text(ops.enabledDone);
    expect(server.sent(`POST /operators/${BEN}/enable`)[0]!.body).toEqual({
      version: 2,
      reason: 'back',
    });
  });

  it('a retry after a lost answer reuses the key; a changed reason gets a new one', async () => {
    const server = new FakeServer();
    server.drop(DISABLE, { times: 6 });
    const { user } = open(server, BEN_PATH);
    await user.click(await button(ops.disable));
    const box = await dialog();
    const send = () => user.click(box.getByRole('button', { name: ops.disable }));
    await user.type(box.getByLabelText(en.common.reason), 'left');
    await send();
    await box.findByText(ops.retrySafe, {}, { timeout: 4000 });
    await send();
    await waitFor(() => expect(server.sent(DISABLE)).toHaveLength(6), { timeout: 4000 });
    await box.findByText(ops.retrySafe, {}, { timeout: 4000 });
    expect(new Set(keys(server, DISABLE)).size).toBe(1);
    await user.type(box.getByLabelText(en.common.reason), ' again');
    await send();
    await noDialog();
    expect(new Set(keys(server, DISABLE)).size).toBe(2);
  }, 20_000);

  it('a double click sends one request', async () => {
    const server = new FakeServer();
    const held = server.hold(DISABLE);
    const { user } = open(server, BEN_PATH);
    await user.click(await button(ops.disable));
    const box = await dialog();
    await user.type(box.getByLabelText(en.common.reason), 'left{Enter}{Enter}');
    await user.keyboard('{Enter}{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeNull();
    await held.release();
    await noDialog();
    expect(server.sent(DISABLE)).toHaveLength(1);
  });

  it('409 keeps the reason and offers reload', async () => {
    const server = new FakeServer();
    const { user } = open(server, BEN_PATH);
    await user.click(await button(ops.disable));
    const box = await dialog();
    server.change(BEN, { displayName: 'Benedict' });
    await user.type(box.getByLabelText(en.common.reason), 'left');
    await user.click(box.getByRole('button', { name: ops.disable }));
    await box.findByText(en.common.staleTitle);
    await user.click(box.getByRole('button', { name: en.common.reload }));
    await waitFor(() => expect(box.queryByText(en.common.staleTitle)).toBeNull());
    expect(box.getByLabelText(en.common.reason)).toHaveProperty('value', 'left');
    await user.click(box.getByRole('button', { name: ops.disable }));
    await noDialog();
    expect(server.sent(DISABLE)[1]!.body).toEqual({ version: 2, reason: 'left' });
  });

  it('says when the last owner cannot be disabled, without claiming success', async () => {
    const server = new FakeServer();
    server.fail(DISABLE, problem(409, 'last_owner_required'));
    const { user } = open(server, BEN_PATH);
    await user.click(await button(ops.disable));
    const box = await dialog();
    await user.type(box.getByLabelText(en.common.reason), 'x');
    await user.click(box.getByRole('button', { name: ops.disable }));
    await box.findByText(en.errors.problem.last_owner_required);
    expect(box.queryByText(en.common.staleTitle)).toBeNull();
    expect(page()).not.toContain(ops.disabledDone);
  });
});

// ---------------------------------------------------------------- reset password

describe('P1-26 reset password', () => {
  async function openReset(app: ReturnType<typeof open>) {
    await app.user.click(await button(ops.resetPassword));
    return dialog();
  }

  it('confirms, sends version and password with a key, and keeps the password nowhere', async () => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    const box = await openReset(app);
    expect(box.getByText(fill(ops.resetPasswordConfirm, { name: 'Ben' }))).toBeTruthy();
    const field = box.getByLabelText(ops.temporaryPassword, { selector: 'input' });
    expect(field.getAttribute('type')).toBe('password');
    await expectAccessible();
    expect(server.writes()).toEqual([]);
    await app.user.type(field, SECRET);
    await app.user.click(box.getByRole('button', { name: ops.resetPassword }));
    await noDialog();
    await text(ops.passwordReset);
    expect(server.sent(RESET)[0]!.body).toEqual({ version: 1, temporaryPassword: SECRET });
    expect(keys(server, RESET)[0]).toBeTruthy();
    await tick();
    expectSecretNowhere(SECRET, app, server);
    const again = await openReset(app);
    expect(again.getByLabelText(ops.temporaryPassword, { selector: 'input' })).toHaveProperty(
      'value',
      '',
    );
  });

  it('a retry after a lost answer reuses the key', async () => {
    const server = new FakeServer();
    server.drop(RESET, { apply: true, times: 3 });
    const app = open(server, BEN_PATH);
    const box = await openReset(app);
    await app.user.type(box.getByLabelText(ops.temporaryPassword, { selector: 'input' }), SECRET);
    await app.user.click(box.getByRole('button', { name: ops.resetPassword }));
    await box.findByText(ops.retrySafe, {}, { timeout: 4000 });
    await app.user.click(box.getByRole('button', { name: ops.resetPassword }));
    await noDialog();
    expect(new Set(keys(server, RESET)).size).toBe(1);
    expect(server.ben.version).toBe(2);
    await tick();
    expectSecretNowhere(SECRET, app, server);
  });
});

// ---------------------------------------------------------------- access

describe('P1-26 access per branch (replace-all)', () => {
  const add = async (app: ReturnType<typeof open>, set: string, branch = '') => {
    await app.user.selectOptions(await select(ops.permissionSet), set);
    await app.user.selectOptions(await select(ops.branch, ops.assignments), branch);
    await app.user.click(await button(ops.addAssignment));
  };
  const save = async (app: ReturnType<typeof open>) => app.user.click(await button(ops.saveAccess));
  /** Presses Save, proves that nothing left yet, then confirms. Returns the dialog's text. */
  const confirmSave = async (app: ReturnType<typeof open>, server: FakeServer) => {
    const before = server.sent(PUT).length;
    await save(app);
    const box = await dialog();
    const shown = screen.getByRole('dialog').textContent ?? '';
    await tick();
    expect(server.sent(PUT), 'no PUT before Confirm').toHaveLength(before);
    await app.user.click(box.getByRole('button', { name: en.common.confirm }));
    await noDialog();
    return shown;
  };
  const listIn = (server: FakeServer, index: number) => new Set(sentList(server, index));
  const sentList = (server: FakeServer, index = 0) =>
    (server.sent(PUT)[index]!.body!.assignments as { permissionSetId: string; branchId?: string }[])
      .map((a) => `${a.permissionSetId}@${a.branchId ?? 'all'}`)
      .sort();
  const key = (set: string, branch = 'all') => `${set}@${branch}`;

  it('adds a set for one branch and for all branches, keeping what was there', async () => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    await add(app, HELPER, CEB);
    await add(app, CASHIER, '');
    await confirmSave(app, server);
    await text(ops.accessSaved);
    expect(server.sent(PUT)[0]!.body!.version).toBe(1);
    expect(sentList(server)).toEqual([key(CASHIER, MNL), key(HELPER, CEB), key(CASHIER)].sort());
  });

  it.each([
    ['Owner', OWNER],
    ['a set with organization permissions', PEOPLE],
  ])('%s can only be given for all branches', async (_, set) => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    await app.user.selectOptions(await select(ops.permissionSet), CASHIER);
    await app.user.selectOptions(await select(ops.branch, ops.assignments), CEB);
    await app.user.selectOptions(await select(ops.permissionSet), set);
    // The branch picked for the other set does not carry over, and none is assumed.
    const branches = await select(ops.branch, ops.assignments);
    expect(within(branches).queryByRole('option', { name: 'Cebu' })).toBeNull();
    const addButton = await button(ops.addAssignment);
    expect(addButton.getAttribute('aria-disabled')).toBe('true');
    await app.user.click(addButton);
    expect(screen.queryByText(ops.unsaved)).toBeNull();
    await app.user.selectOptions(branches, '');
    await app.user.click(addButton);
    await confirmSave(app, server);
    await text(ops.accessSaved);
    expect(sentList(server)).toEqual([key(CASHIER, MNL), key(set)].sort());
  });

  it('adds nothing until a branch is chosen, "All branches" included', async () => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    await app.user.selectOptions(await select(ops.permissionSet), HELPER);
    const branches = (await select(ops.branch, ops.assignments)) as HTMLSelectElement;
    expect(branches.selectedOptions[0]!.textContent).toBe(ops.chooseBranch);
    const addButton = await button(ops.addAssignment);
    expect(addButton.getAttribute('aria-disabled')).toBe('true');
    await app.user.click(addButton);
    expect(screen.queryByText(ops.unsaved)).toBeNull();
    await app.user.selectOptions(branches, '');
    await app.user.click(addButton);
    expect(await removeButton('Helper', ops.allBranches)).toBeTruthy();
    // The next entry needs its own choice again.
    expect(branches.selectedOptions[0]!.textContent).toBe(ops.chooseBranch);
    expect(server.writes()).toEqual([]);
  });

  it('confirms an addition: who, what is added, and nothing is sent on cancel or Escape', async () => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    await add(app, HELPER, CEB);
    await save(app);
    let box = await dialog();
    expect(box.getByText('Ben (ben)')).toBeTruthy();
    expect(box.getByText(fill(ops.addConfirm, { name: 'Ben' }))).toBeTruthy();
    expect(box.getByText(ops.adding)).toBeTruthy();
    expect(box.queryByText(ops.removing)).toBeNull();
    expect(box.getByRole('listitem').textContent).toContain('Helper · Cebu');
    await expectAccessible();
    await app.user.click(box.getByRole('button', { name: en.common.cancel }));
    await noDialog();
    await save(app);
    await dialog();
    await app.user.keyboard('{Escape}');
    await noDialog();
    expect(server.writes()).toEqual([]);
    await save(app);
    box = await dialog();
    await app.user.click(box.getByRole('button', { name: en.common.confirm }));
    await text(ops.accessSaved);
    expect(server.sent(PUT)).toHaveLength(1);
  });

  it('a change that both adds and removes lists each under its own heading', async () => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    await app.user.click(await removeButton('Cashier', 'Manila'));
    await add(app, HELPER, CEB);
    await save(app);
    const box = await dialog();
    const [added, removed] = box.getAllByRole('list');
    expect(added!.textContent).toContain('Helper · Cebu');
    expect(added!.textContent).not.toContain('Cashier');
    expect(removed!.textContent).toContain('Cashier · Manila');
    expect(removed!.textContent).not.toContain('Helper');
    expect(box.getByText(ops.adding)).toBeTruthy();
    expect(box.getByText(ops.removing)).toBeTruthy();
    expect(server.writes()).toEqual([]);
  });

  it('does not offer an archived branch, and keeps an old assignment to one', async () => {
    const server = new FakeServer();
    server.change(BEN, { assignments: [{ id: uuid(1), permissionSetId: CASHIER, branchId: OLD }] });
    const app = open(server, BEN_PATH);
    const branches = await select(ops.branch, ops.assignments);
    expect(within(branches).queryByRole('option', { name: /Old Town/ })).toBeNull();
    await text(new RegExp(fill(ops.archivedBranch, { name: 'Old Town' }).replace(/[()]/g, '\\$&')));
    await add(app, HELPER);
    await confirmSave(app, server);
    await text(ops.accessSaved);
    expect(sentList(server)).toEqual([key(CASHIER, OLD), key(HELPER)].sort());
  });

  it('keeps assignments of a branch and a set it cannot name', async () => {
    const server = new FakeServer();
    server.change(BEN, {
      assignments: [{ id: uuid(1), permissionSetId: uuid(77), branchId: uuid(88) }],
    });
    const app = open(server, BEN_PATH);
    await text(ops.unknownSet);
    await add(app, HELPER);
    await confirmSave(app, server);
    await text(ops.accessSaved);
    expect(sentList(server)).toEqual([key(uuid(77), uuid(88)), key(HELPER)].sort());
  });

  it('a caller without branches.view keeps every branch assignment and asks for no branch list', async () => {
    const server = new FakeServer(grants('operators.view', 'operators.manage'));
    server.change(BEN, {
      assignments: [
        { id: uuid(1), permissionSetId: CASHIER, branchId: MNL },
        { id: uuid(2), permissionSetId: HELPER, branchId: CEB },
      ],
    });
    server.me.branches = [server.branches[0]!];
    const app = open(server, BEN_PATH);
    await add(app, HELPER);
    await confirmSave(app, server);
    await text(ops.accessSaved);
    expect(sentList(server)).toEqual([key(CASHIER, MNL), key(HELPER, CEB), key(HELPER)].sort());
    expect(server.sent('GET /branches')).toEqual([]);
  });

  it('reads every page of sets and branches', async () => {
    const server = new FakeServer();
    server.pageSize = 1;
    const app = open(server, BEN_PATH);
    await add(app, PEOPLE);
    await add(app, HELPER, CEB);
    await confirmSave(app, server);
    await text(ops.accessSaved);
    expect(sentList(server)).toContain(key(HELPER, CEB));
  });

  it('asks before removing, lists what goes, and cancel sends nothing', async () => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    await app.user.click(await removeButton('Cashier', 'Manila'));
    await save(app);
    const box = await dialog();
    expect(box.getByText('Ben (ben)')).toBeTruthy();
    expect(box.getByText(fill(ops.removeConfirm, { name: 'Ben' }))).toBeTruthy();
    expect(box.getByText(ops.removing)).toBeTruthy();
    expect(box.queryByText(ops.adding)).toBeNull();
    expect(box.getByRole('listitem').textContent).toContain('Cashier');
    await expectAccessible();
    await app.user.click(box.getByRole('button', { name: en.common.cancel }));
    await noDialog();
    expect(server.writes()).toEqual([]);
    await save(app);
    await app.user.click((await dialog()).getByRole('button', { name: en.common.confirm }));
    await text(ops.accessSaved);
    expect(sentList(server)).toEqual([]);
  });

  it('discarding goes back to the saved list and sends nothing', async () => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    await app.user.click(await removeButton('Cashier', 'Manila'));
    await app.user.click(await button(ops.discard));
    expect(await removeButton('Cashier', 'Manila')).toBeTruthy();
    expect(server.writes()).toEqual([]);
  });

  it("409: keeps the edit, and saving it keeps another person's addition", async () => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    await add(app, HELPER);
    server.change(BEN, {
      assignments: [...server.ben.assignments, { id: uuid(5), permissionSetId: PEOPLE }],
    });
    await confirmSave(app, server);
    await text(en.common.staleTitle);
    await save(app);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(server.sent(PUT)).toHaveLength(1);
    await app.user.click(await button(en.common.reload));
    await text(ops.currentAccess);
    expect(await removeButton('Helper', ops.allBranches)).toBeTruthy();
    expect(await removeButton('People', ops.allBranches)).toBeTruthy();
    const shown = await confirmSave(app, server);
    expect(shown).toContain('Helper');
    expect(shown).not.toContain(ops.removing);
    expect(shown).not.toContain('People');
    await text(ops.accessSaved);
    expect(sentList(server, 1)).toEqual([key(CASHIER, MNL), key(HELPER), key(PEOPLE)].sort());
    expect(server.sent(PUT)[1]!.body!.version).toBe(2);
  });

  it.each(['a 409', 'a background refetch'])(
    "another admin's revocation found by %s is never re-sent",
    async (how) => {
      const server = new FakeServer();
      const app = open(server, BEN_PATH);
      await add(app, HELPER);
      server.change(BEN, { assignments: [] });
      if (how === 'a 409') await confirmSave(app, server);
      else await focusWindow();
      await text(en.common.staleTitle);
      const before = server.sent(PUT).length;
      await app.user.click(await button(en.common.reload));
      await text(ops.currentAccess);
      noButton(fill(ops.removeNamed, { set: 'Cashier', branch: 'Manila' }));
      const shown = await confirmSave(app, server);
      expect(shown).not.toContain('Cashier');
      await text(ops.accessSaved);
      expect(server.sent(PUT)).toHaveLength(before + 1);
      expect(sentList(server, before)).toEqual([key(HELPER)]);
      expect(server.ben.assignments.map((a) => a.permissionSetId)).toEqual([HELPER]);
    },
  );

  it('a removal survives a reload without undoing what another admin changed', async () => {
    const server = new FakeServer();
    server.change(BEN, {
      assignments: [
        { id: uuid(1), permissionSetId: CASHIER, branchId: MNL },
        { id: uuid(2), permissionSetId: HELPER, branchId: CEB },
      ],
    });
    const app = open(server, BEN_PATH);
    await app.user.click(await removeButton('Cashier', 'Manila'));
    // The other admin revokes Helper and grants People.
    server.change(BEN, {
      assignments: [
        { id: uuid(1), permissionSetId: CASHIER, branchId: MNL },
        { id: uuid(5), permissionSetId: PEOPLE },
      ],
    });
    await focusWindow();
    await app.user.click(await button(en.common.reload));
    await text(ops.currentAccess);
    await confirmSave(app, server);
    await text(ops.accessSaved);
    expect(server.sent(PUT)).toHaveLength(1);
    expect(listIn(server, 0)).toEqual(new Set([key(PEOPLE)]));
  });

  it('when another admin already made the same change there is nothing left to send', async () => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    await app.user.click(await removeButton('Cashier', 'Manila'));
    server.change(BEN, { assignments: [] });
    await focusWindow();
    await waitFor(() => expect(screen.queryByText(ops.unsaved)).toBeNull());
    expect(screen.queryByText(en.common.staleTitle)).toBeNull();
    await save(app);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(server.writes()).toEqual([]);
  });

  it('a change by someone else found in the background blocks saving until reloaded', async () => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    await add(app, HELPER);
    server.change(BEN, {
      assignments: [...server.ben.assignments, { id: uuid(5), permissionSetId: PEOPLE }],
    });
    await focusWindow();
    await text(en.common.staleTitle);
    await save(app);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(server.sent(PUT)).toEqual([]);
  });

  it('a change that arrives while the removal is being confirmed closes the confirmation', async () => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    await app.user.click(await removeButton('Cashier', 'Manila'));
    await save(app);
    await dialog();
    server.change(BEN, {
      assignments: [...server.ben.assignments, { id: uuid(5), permissionSetId: PEOPLE }],
    });
    await focusWindow();
    await noDialog();
    expect(server.sent(PUT)).toEqual([]);
  });

  it('reloading after that does not reopen the confirmation by itself', async () => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    await app.user.click(await removeButton('Cashier', 'Manila'));
    await save(app);
    await dialog();
    server.change(BEN, {
      assignments: [...server.ben.assignments, { id: uuid(5), permissionSetId: PEOPLE }],
    });
    await focusWindow();
    await noDialog();
    await app.user.click(await button(en.common.reload));
    await text(ops.currentAccess);
    // Nothing was pressed after Reload, so nothing should be asking to be confirmed.
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a lost answer to saving access that did arrive is shown as saved on the server, not resent', async () => {
    const server = new FakeServer();
    server.drop(PUT, { apply: true });
    const app = open(server, BEN_PATH);
    await add(app, HELPER);
    await confirmSave(app, server);
    await text(ops.outcomeUnknown);
    await waitFor(() => expect(screen.queryByText(ops.unsaved)).toBeNull());
    expect(await removeButton('Helper', ops.allBranches)).toBeTruthy();
    expect(server.sent(PUT)).toHaveLength(1);
  });

  it('400 for a choice that is gone keeps the list and says so', async () => {
    const server = new FakeServer();
    server.fail(
      PUT,
      problem(400, 'validation_failed', {
        errors: [{ pointer: '/assignments/1/branchId', code: 'invalid_value' }],
      }),
    );
    const app = open(server, BEN_PATH);
    await add(app, HELPER, CEB);
    await confirmSave(app, server);
    await text(ops.choiceGone);
    expect(await removeButton('Helper', 'Cebu')).toBeTruthy();
    expect(await removeButton('Cashier', 'Manila')).toBeTruthy();
  });

  it.each([
    ['cannot_grant_permission', 403],
    ['target_outranks_caller', 403],
    ['owner_required', 403],
    ['last_owner_required', 409],
  ] as const)('%s is explained and nothing is claimed saved', async (code, status) => {
    const server = new FakeServer();
    server.fail(PUT, problem(status, code));
    const app = open(server, BEN_PATH);
    await add(app, HELPER);
    await confirmSave(app, server);
    await text(en.errors.problem[code]);
    expect(page()).not.toContain(ops.accessSaved);
    expect(await removeButton('Helper', ops.allBranches)).toBeTruthy();
  });
});

// ---------------------------------------------------------------- sign out devices

describe('P1-26 sign out devices', () => {
  it('asks first, then deletes the sessions', async () => {
    const server = new FakeServer();
    const { user } = open(server, BEN_PATH);
    await user.click(await button(ops.signOutDevices));
    const box = await dialog();
    expect(box.getByText(fill(ops.signOutDevicesConfirm, { name: 'Ben' }))).toBeTruthy();
    await user.click(box.getByRole('button', { name: en.common.cancel }));
    await noDialog();
    expect(server.writes()).toEqual([]);
    await user.click(await button(ops.signOutDevices));
    await user.click((await dialog()).getByRole('button', { name: ops.signOutDevices }));
    await text(ops.signedOutDone);
    expect(server.sent(SIGNOUT)).toHaveLength(1);
  });

  it('for your own account warns, and returns to sign-in', async () => {
    const server = new FakeServer();
    const { user } = open(server, `/operators/${ANA}`);
    await user.click(await button(ops.signOutDevices));
    const box = await dialog();
    expect(box.getByText(ops.signOutSelfConfirm)).toBeTruthy();
    const held = server.hold(`DELETE /operators/${ANA}/sessions`);
    await user.click(box.getByRole('button', { name: ops.signOutDevices }));
    server.signedIn = false;
    await held.release();
    expect(await button(en.auth.signIn)).toBeTruthy();
    expect(page()).not.toContain('ben');
  });
});

describe('P1-26 review fixes', () => {
  const spelling = (field: HTMLElement) => {
    expect(field.getAttribute('spellcheck')).toBe('false');
    expect(field.getAttribute('autocapitalize')).toBe('none');
    expect(field.getAttribute('autocorrect')).toBe('off');
  };

  it('a shown temporary password is not spell-checked or corrected, on create', async () => {
    const { user } = open(new FakeServer(), '/operators/new');
    const field = await input(ops.temporaryPassword);
    spelling(field);
    await user.click(screen.getByLabelText(ops.showPassword));
    expect(field.getAttribute('type')).toBe('text');
    spelling(field);
  });

  it('a shown temporary password is not spell-checked or corrected, on reset', async () => {
    const { user } = open(new FakeServer(), BEN_PATH);
    await user.click(await button(ops.resetPassword));
    const box = await dialog();
    const field = box.getByLabelText(ops.temporaryPassword, { selector: 'input' });
    await user.click(box.getByLabelText(ops.showPassword));
    expect(field.getAttribute('type')).toBe('text');
    spelling(field);
  });

  it('every confirmation names the operator and the username', async () => {
    const server = new FakeServer();
    server.change(BEN, { displayName: 'Sam' });
    const { user } = open(server, BEN_PATH);
    for (const name of [ops.disable, ops.resetPassword, ops.signOutDevices]) {
      await user.click(await button(name));
      expect((await dialog()).getByText('Sam (ben)')).toBeTruthy();
      await user.keyboard('{Escape}');
      await noDialog();
    }
    server.change(BEN, { status: 'disabled' });
    await focusWindow();
    await user.click(await button(ops.enable));
    expect((await dialog()).getByText('Sam (ben)')).toBeTruthy();
  });

  it.each([false, true])(
    'a lost answer to sign out devices (done: %s) does not promise that pressing again is safe',
    async (apply) => {
      const server = new FakeServer();
      server.drop(SIGNOUT, { apply });
      const { user } = open(server, BEN_PATH);
      await user.click(await button(ops.signOutDevices));
      const box = await dialog();
      const reads = server.sent(`GET /operators/${BEN}`).length;
      await user.click(box.getByRole('button', { name: ops.signOutDevices }));
      await box.findByText(ops.outcomeUnknown);
      expect(page()).not.toContain(ops.retrySafe);
      expect(page()).not.toContain(ops.signedOutDone);
      expect(server.sent(SIGNOUT)).toHaveLength(1);
      await waitFor(() =>
        expect(server.sent(`GET /operators/${BEN}`).length).toBeGreaterThan(reads),
      );
    },
  );

  it('the "operator added" message does not come back', async () => {
    const server = new FakeServer();
    const { user, router } = open(server, '/operators/new');
    await fillNew(user);
    await user.click(await button(en.common.create));
    await text(ops.created);
    const at = router.state.location.pathname;
    await waitFor(() => expect(router.state.location.state).toBeNull());
    expect(screen.getByText(ops.created)).toBeTruthy();
    await act(() => router.navigate('/operators'));
    await screen.findByRole('link', { name: /Cora/ });
    await act(() => router.navigate(-1));
    await heading('Cora');
    expect(router.state.location.pathname).toBe(at);
    expect(screen.queryByText(ops.created)).toBeNull();
  });
});

// ---------------------------------------------------------------- permissions and 403

const ACTIONS = [ops.disable, ops.resetPassword, ops.signOutDevices, ops.saveName, ops.saveAccess];

describe('P1-26 permissions', () => {
  it.each([
    ['only operators.view', grants('operators.view', 'branches.view')],
    [
      'operators.manage for one branch only',
      [
        ...grants('operators.view', 'branches.view'),
        { permission: 'operators.manage', allBranches: false, branchIds: [MNL] },
      ] as Grant[],
    ],
  ])('with %s nothing that changes is offered', async (_, mine) => {
    const server = new FakeServer(mine);
    const { router } = open(server, BEN_PATH);
    await text(/Cashier/);
    await text(/Manila/);
    for (const name of [...ACTIONS, ops.enable, ops.addAssignment]) noButton(name);
    noButton(/^Remove access/);
    expect(screen.queryByLabelText(ops.displayName)).toBeNull();
    expect(screen.queryByLabelText(ops.permissionSet)).toBeNull();
    await expectAccessible();
    await act(() => router.navigate('/operators'));
    await screen.findByRole('link', { name: /Ben/ });
    expect(screen.queryByRole('link', { name: ops.add })).toBeNull();
    await act(() => router.navigate('/operators/new'));
    await text(en.common.noPermission);
    expect(screen.queryByLabelText(ops.temporaryPassword)).toBeNull();
    expect(server.writes()).toEqual([]);
  });

  it.each(['/operators', '/operators/new', BEN_PATH])(
    'without operators.view %s asks for no operator data',
    async (path) => {
      const server = new FakeServer(grants('branches.view'));
      open(server, path);
      await text(en.common.noPermission);
      expect(server.calls.filter((c) => !c.path.startsWith('/auth/'))).toEqual([]);
    },
  );

  it('your own account offers no disable, reset or access change', async () => {
    open(new FakeServer(), `/operators/${ANA}`);
    await text(ops.selfNotice);
    for (const name of [ops.disable, ops.resetPassword, ops.saveAccess, ops.addAssignment]) {
      noButton(name);
    }
    noButton(/^Remove access/);
  });

  it.each(['/operators', BEN_PATH])(
    'a 403 on reading %s is shown as no permission',
    async (path) => {
      const server = new FakeServer();
      server.fail(`GET ${path}`, problem(403, 'forbidden'));
      open(server, path);
      await text(en.common.noPermission);
      expect(page()).not.toContain(en.shell.errorTitle);
    },
  );

  /** The permission is taken away after the screen was drawn. */
  const demote = (server: FakeServer) => {
    server.me.permissions = grants('operators.view', 'branches.view');
  };
  const forbidden = en.errors.problem.forbidden;

  it('403 on create: said, and the form goes away', async () => {
    const server = new FakeServer();
    const { user } = open(server, '/operators/new');
    await fillNew(user);
    demote(server);
    await user.click(await button(en.common.create));
    await text(en.common.noPermission);
    expect(server.operators).toHaveLength(2);
  });

  it('403 on rename: said, and the actions go away', async () => {
    const server = new FakeServer();
    const { user } = open(server, BEN_PATH);
    await user.type(await input(ops.displayName), 'x');
    demote(server);
    await user.click(await button(ops.saveName));
    await text(forbidden);
    await waitFor(() => noButton(ops.disable));
  });

  it.each([
    ['disable', ops.disable, en.common.reason],
    ['reset password', ops.resetPassword, ops.temporaryPassword],
    ['sign out devices', ops.signOutDevices, undefined],
  ])('403 on %s: said, dialog closed, actions gone', async (_, name, field) => {
    const server = new FakeServer();
    const { user } = open(server, BEN_PATH);
    await user.click(await button(name));
    const box = await dialog();
    if (field) await user.type(box.getByLabelText(field, { selector: 'input' }), SECRET);
    demote(server);
    await user.click(box.getByRole('button', { name }));
    await noDialog();
    await text(forbidden);
    await waitFor(() => noButton(name));
    expect(server.ben.version).toBe(1);
  });

  it('403 on saving access: said, and the editor goes away', async () => {
    const server = new FakeServer();
    const { user } = open(server, BEN_PATH);
    await user.selectOptions(await select(ops.permissionSet), HELPER);
    await user.selectOptions(await select(ops.branch, ops.assignments), '');
    await user.click(await button(ops.addAssignment));
    demote(server);
    await user.click(await button(ops.saveAccess));
    const box = await dialog();
    expect(server.sent(PUT)).toEqual([]);
    await user.click(box.getByRole('button', { name: en.common.confirm }));
    await text(forbidden);
    await waitFor(() => noButton(ops.saveAccess));
    expect(page()).not.toContain('Helper');
  });
});

describe('P1-26 a refusal that is not about your own permission', () => {
  it.each([
    ['disable', ops.disable, en.common.reason, DISABLE],
    ['reset password', ops.resetPassword, ops.temporaryPassword, RESET],
    ['sign out devices', ops.signOutDevices, undefined, SIGNOUT],
  ])('403 target_outranks_caller on %s is explained', async (_, name, field, line) => {
    const server = new FakeServer();
    server.fail(line, problem(403, 'target_outranks_caller'));
    const { user } = open(server, BEN_PATH);
    await user.click(await button(name));
    const box = await dialog();
    if (field) await user.type(box.getByLabelText(field, { selector: 'input' }), SECRET);
    await user.click(box.getByRole('button', { name }));
    await noDialog();
    await text(en.errors.problem.target_outranks_caller);
    expect(await button(name)).toBeTruthy();
  });

  it('403 owner_required on rename is explained and the typing stays', async () => {
    const server = new FakeServer();
    server.fail(PATCH, problem(403, 'owner_required'));
    const { user } = open(server, BEN_PATH);
    const name = await input(ops.displayName);
    await user.type(name, 'x');
    await user.click(await button(ops.saveName));
    await text(en.errors.problem.owner_required);
    expect(name).toHaveProperty('value', 'Benx');
  });
});

// ---------------------------------------------------------------- one operator at a time

describe('P1-26 nothing of one operator reaches the next', () => {
  async function signOutAndIn(app: ReturnType<typeof open>, server: FakeServer) {
    await act(() => app.auth.logout());
    await button(en.auth.signIn);
    for (const gone of ['Ben', 'Cashier', 'Manila']) expect(page()).not.toContain(gone);
    server.me = { id: uuid(50), username: 'zed', permissions: [], branches: [] };
    await app.user.type(await input(en.auth.username), 'zed');
    await app.user.type(await input(en.auth.password), 'zed-password-1{Enter}');
    await screen.findByRole('link', { name: en.auth.account });
  }

  it('after sign-out and another sign-in there is no operator data on screen or in the cache', async () => {
    const server = new FakeServer();
    const app = open(server, BEN_PATH);
    await heading('Ben');
    await app.user.type(await input(ops.displayName), ' typed by ana');
    await app.user.click(await button(ops.resetPassword));
    await app.user.type(
      (await dialog()).getByLabelText(ops.temporaryPassword, { selector: 'input' }),
      SECRET,
    );
    await signOutAndIn(app, server);
    await text(en.common.noPermission);
    expect(screen.queryByRole('dialog')).toBeNull();
    for (const gone of ['Ben', 'Cashier', 'typed by ana']) expect(page()).not.toContain(gone);
    const cache = app.auth.getSnapshot().queryClient.getQueryCache().getAll();
    expect(JSON.stringify(cache.map((q) => q.state.data ?? null))).not.toContain('ben');
    expectSecretNowhere(SECRET, app, server);
  });

  it('a list that arrives after the operator switched is not shown', async () => {
    const server = new FakeServer();
    const held = server.hold('GET /operators');
    const app = open(server, '/operators');
    await waitFor(() => expect(held.arrived()).toBe(1));
    await signOutAndIn(app, server);
    await held.release();
    expect(page()).not.toContain('Ben');
    const cache = app.auth.getSnapshot().queryClient.getQueryCache().getAll();
    expect(JSON.stringify(cache.map((q) => q.state.data ?? null))).not.toContain('ben');
  });

  it('a create answered after the operator switched neither navigates nor shows', async () => {
    const server = new FakeServer();
    const app = open(server, '/operators/new');
    await fillNew(app.user);
    const held = server.hold('POST /operators');
    await app.user.click(await button(en.common.create));
    await waitFor(() => expect(held.arrived()).toBe(1));
    await signOutAndIn(app, server);
    const at = app.router.state.location.pathname;
    await held.release();
    expect(app.router.state.location.pathname).toBe(at);
    expect(page()).not.toContain(ops.created);
    expectSecretNowhere(SECRET, app, server);
  });
});

// ---------------------------------------------------------------- language and accessibility

describe('P1-26 English and Filipino', () => {
  const placeholders = (value: string) => [...value.matchAll(/\{\{\w+\}\}/g)].map(String).sort();

  it('every operator string exists in both, with the same placeholders', () => {
    expect(Object.keys(fil.operators).sort()).toEqual(Object.keys(en.operators).sort());
    for (const [name, value] of Object.entries(en.operators)) {
      const other = fil.operators[name as keyof typeof fil.operators];
      expect(other.trim(), name).not.toBe('');
      expect(placeholders(other), name).toEqual(placeholders(value));
    }
  });

  it('sentences are really translated', () => {
    const same = Object.entries(en.operators)
      .filter(
        ([name, value]) => value.split(' ').length > 2 && fil.operators[name as never] === value,
      )
      .map(([name]) => name);
    expect(same).toEqual([]);
  });

  it.each(['/operators', '/operators/new', BEN_PATH, `/operators/${ANA}`])(
    '%s is in Filipino and passes the accessibility check',
    async (path) => {
      localStorage.setItem('club.language', 'fil');
      open(new FakeServer(), path);
      if (path === '/operators') await screen.findByRole('link', { name: /Ben/ });
      else if (path === '/operators/new') await input(fil.operators.username);
      else await text(/Manila|Owner/);
      await tick();
      const english = Object.entries(en.operators)
        .filter(([name, value]) => {
          const other = fil.operators[name as keyof typeof fil.operators];
          return value !== other && value.length > 8 && !other.includes(value);
        })
        .map(([, value]) => value)
        .filter((value) => page().includes(value));
      expect(english).toEqual([]);
      expect(page()).not.toMatch(/operators:|common:|errors:|\{\{/);
      await expectAccessible();
    },
  );

  it.each(['/operators', '/operators/new', BEN_PATH])(
    '%s passes the accessibility check in English',
    async (path) => {
      open(new FakeServer(), path);
      if (path === '/operators') await screen.findByRole('link', { name: /Ben/ });
      else if (path === '/operators/new') await input(ops.username);
      else await select(ops.permissionSet);
      await expectAccessible();
    },
  );

  it('gives focus back to the button that opened a dialog', async () => {
    const { user } = open(new FakeServer(), BEN_PATH);
    for (const name of [ops.disable, ops.resetPassword, ops.signOutDevices]) {
      const opener = await button(name);
      await user.click(opener);
      await dialog();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(document.activeElement).toBe(opener));
    }
  });
});

// ---------------------------------------------------------------- P1-37

const NO_ACCESS = {
  rename: false,
  reset: false,
  changeStatus: false,
  replaceAssignments: false,
  revokeSessions: false,
  unlockLogin: false,
};
const ALL_ACCESS = {
  rename: true,
  reset: true,
  changeStatus: true,
  replaceAssignments: true,
  revokeSessions: true,
  unlockLogin: true,
};
type Access = typeof ALL_ACCESS;

/** Sets a field as the server sends it, without a new version. */
const serve = (server: FakeServer, id: string, over: Partial<Operator>) => {
  server.operators = server.operators.map((o) => (o.id === id ? { ...o, ...over } : o));
};
const shown = () => ({
  rename: screen.queryByRole('button', { name: ops.saveName }) !== null,
  reset: screen.queryByRole('button', { name: ops.resetPassword }) !== null,
  changeStatus: screen.queryByRole('button', { name: ops.disable }) !== null,
  replaceAssignments: screen.queryByLabelText(ops.permissionSet) !== null,
  revokeSessions: screen.queryByRole('button', { name: ops.signOutDevices }) !== null,
});
const loaded = async () => {
  await text(/Cashier/);
  await text(/Manila/);
  await tick();
};
const values = (element: HTMLElement) =>
  [...element.querySelectorAll('option')].map((option) => option.value);
const SCREEN_FLAGS = [
  'rename',
  'reset',
  'changeStatus',
  'replaceAssignments',
  'revokeSessions',
] as const;

/** The five flags that have a control on the screen, all with one value. */
const onScreen = (value: boolean) => Object.fromEntries(SCREEN_FLAGS.map((flag) => [flag, value]));

describe('P1-37 rule-10 the operator screen hides what callerAccess says is false', () => {
  it.each(SCREEN_FLAGS)('only %s true: only that is offered', async (flag) => {
    const server = new FakeServer();
    serve(server, BEN, { callerAccess: { ...NO_ACCESS, [flag]: true } });
    open(server, BEN_PATH);
    await loaded();
    const none = onScreen(false);
    await waitFor(() => expect(shown()).toEqual({ ...none, [flag]: true }));
  });

  it.each(SCREEN_FLAGS)('only %s false: only that is hidden', async (flag) => {
    const server = new FakeServer();
    serve(server, BEN, { callerAccess: { ...ALL_ACCESS, [flag]: false } });
    open(server, BEN_PATH);
    await loaded();
    const all = onScreen(true);
    await waitFor(() => expect(shown()).toEqual({ ...all, [flag]: false }));
    if (flag === 'replaceAssignments') noButton(/^Remove access/);
    if (flag === 'rename') expect(screen.queryByLabelText(ops.displayName)).toBeNull();
  });

  it('enable is hidden on a disabled operator when changeStatus is false', async () => {
    const server = new FakeServer();
    serve(server, BEN, {
      status: 'disabled',
      callerAccess: { ...ALL_ACCESS, changeStatus: false },
    });
    open(server, BEN_PATH);
    await loaded();
    noButton(ops.enable);
    noButton(ops.disable);
  });

  it('an older server sends no callerAccess: everything is offered', async () => {
    open(new FakeServer(), BEN_PATH);
    await loaded();
    const all = onScreen(true);
    await waitFor(() => expect(shown()).toEqual(all));
  });

  it('true flags give nothing to a caller without operators.manage', async () => {
    const server = new FakeServer(grants('operators.view', 'branches.view'));
    serve(server, BEN, { callerAccess: ALL_ACCESS });
    open(server, BEN_PATH);
    await loaded();
    for (const value of Object.values(shown())) expect(value).toBe(false);
  });

  it('on the own account rename and sign out stay, as the server says', async () => {
    const server = new FakeServer();
    const own: Access = { ...NO_ACCESS, rename: true, revokeSessions: true };
    serve(server, ANA, { callerAccess: own });
    open(server, `/operators/${ANA}`);
    await text(ops.selfNotice);
    expect(await button(ops.saveName)).toBeTruthy();
    expect(await button(ops.signOutDevices)).toBeTruthy();
    noButton(ops.disable);
    noButton(ops.resetPassword);
  });
});

describe('P1-37 rule-10 only sets and branches the caller may grant are offered', () => {
  const only = (server: FakeServer, id: string, all: boolean, branchIds: string[]) => {
    server.sets = server.sets.map((s) =>
      s.id === id
        ? { ...s, callerAccess: { grantAllBranches: all, grantBranchIds: branchIds } }
        : s,
    );
  };

  it('one branch only: no All branches, no other branch, and a set for nowhere is not offered', async () => {
    const server = new FakeServer();
    only(server, CASHIER, false, [CEB]);
    only(server, OWNER, false, []);
    only(server, HELPER, false, []);
    only(server, PEOPLE, true, []);
    const { user } = open(server, BEN_PATH);
    await loaded();
    const set = await select(ops.permissionSet);
    await waitFor(() => expect(values(set)).toEqual(['', CASHIER, PEOPLE]));
    await user.selectOptions(set, CASHIER);
    const branch = await select(ops.branch, ops.assignments);
    expect(values(branch)).toEqual(['choose', CEB]);
    // Ben has Cashier for Manila, which this caller may not take away.
    noButton(/^Remove access/);
  });

  it('keeps an assignment the caller may not remove when another is added', async () => {
    const server = new FakeServer();
    only(server, CASHIER, false, []);
    only(server, HELPER, true, [MNL, CEB]);
    const { user } = open(server, BEN_PATH);
    await loaded();
    await user.selectOptions(await select(ops.permissionSet), HELPER);
    await user.selectOptions(await select(ops.branch, ops.assignments), CEB);
    await user.click(await button(ops.addAssignment));
    await user.click(await button(ops.saveAccess));
    await user.click((await dialog()).getByRole('button', { name: en.common.confirm }));
    await waitFor(() => expect(server.sent(PUT)).toHaveLength(1));
    expect(server.sent(PUT)[0]!.body!.assignments).toEqual(
      expect.arrayContaining([
        { permissionSetId: CASHIER, branchId: MNL },
        { permissionSetId: HELPER, branchId: CEB },
      ]),
    );
    expect(server.sent(PUT)[0]!.body!.assignments).toHaveLength(2);
  });
});

describe('P1-37 the server, not this device, says a temporary password has expired', () => {
  it.each(['en', 'fil'] as const)('flag true with a deadline far ahead (%s)', async (language) => {
    localStorage.setItem('club.language', language);
    const strings = resources[language].operators;
    const server = new FakeServer();
    serve(server, BEN, {
      mustChangePassword: true,
      mustChangeBy: '2099-01-01T00:00:00Z',
      mustChangeExpired: true,
    });
    open(server, BEN_PATH);
    expect(await text(strings.resetNeeded)).toBeTruthy();
    expect(page()).not.toContain('2099');
  });

  it.each(['en', 'fil'] as const)('flag false with a deadline long past (%s)', async (language) => {
    localStorage.setItem('club.language', language);
    const strings = resources[language].operators;
    const server = new FakeServer();
    const deadline = '2001-03-04T05:06:00Z';
    serve(server, BEN, {
      mustChangePassword: true,
      mustChangeBy: deadline,
      mustChangeExpired: false,
    });
    open(server, BEN_PATH);
    const time = formatDateTime(deadline, { language, timeZone: 'Asia/Manila' });
    expect(await text(fill(strings.temporaryUntil, { time }))).toBeTruthy();
    expect(page()).not.toContain(strings.resetNeeded);
  });
});

const REFUSED_NAMES: [string, string][] = [
  ['a zero-width space', 'Co\u200bra'],
  ['a soft hyphen', 'Co\u00adra'],
  ['a right-to-left override', 'Co\u202era'],
  ['an emoji with a joiner', 'Cora \u{1F468}\u200d\u{1F469}'],
  ['an emoji with a variation selector', 'Cora \u2764\ufe0f'],
];

describe.each(['en', 'fil'] as const)(
  'P1-37 rule-10 names on operator screens (%s)',
  (language) => {
    const strings = resources[language];
    const field = () => input(strings.operators.displayName);

    it.each(REFUSED_NAMES)('create refuses %s and sends nothing', async (_what, name) => {
      localStorage.setItem('club.language', language);
      const server = new FakeServer();
      const { user } = open(server, '/operators/new');
      await user.click(await field());
      await user.paste(name);
      await user.type(await input(strings.operators.username), 'cora');
      await user.type(await input(strings.operators.temporaryPassword), SECRET);
      await user.click(await button(strings.common.create));
      await text(strings.errors.nameCharacters);
      expect((await field()).getAttribute('aria-invalid')).toBe('true');
      expect(server.writes()).toEqual([]);
    });

    it.each(REFUSED_NAMES)('rename refuses %s and sends nothing', async (_what, name) => {
      localStorage.setItem('club.language', language);
      const server = new FakeServer();
      const { user } = open(server, BEN_PATH);
      await user.clear(await field());
      await user.paste(name);
      await user.click(await button(strings.operators.saveName));
      await text(strings.errors.nameCharacters);
      expect((await field()).getAttribute('aria-invalid')).toBe('true');
      expect(server.writes()).toEqual([]);
    });
  },
);
